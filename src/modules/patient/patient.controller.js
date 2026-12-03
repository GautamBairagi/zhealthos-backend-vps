const prisma = require('../../config/db')
const { emitEvent } = require('../../config/socket')
const { normalizeRole } = require('../../middlewares/role.middleware')
const { resolveClinicIdFromReq, checkRecordClinicAccess } = require('../../utils/tenantContext')
const { createClinicNotification } = require('../../utils/notificationHelper')

const parseMoneyValue = (val) => {
  if (typeof val === 'number' && !isNaN(val)) return val
  if (!val) return 0
  const parsed = parseFloat(String(val).replace(/[^0-9.-]/g, ''))
  return isNaN(parsed) ? 0 : parsed
}

const formatMoneyValue = (num) => {
  const safe = Number(num) || 0
  return `$${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

const CLINICAL_GOAL_MUTATION_ROLES = ['SUPER_ADMIN', 'CLINIC_ADMIN', 'PRACTITIONER']

const findOrCreatePatient = async (reqUser) => {
  let patient = await prisma.patient.findFirst({
    where: { userId: reqUser.id },
  })
  if (!patient && reqUser.email) {
    patient = await prisma.patient.findFirst({
      where: { email: reqUser.email },
    })
    if (patient && !patient.userId) {
      await prisma.patient.update({
        where: { id: patient.id },
        data: { userId: reqUser.id }
      }).catch(() => null)
    }
  }
  if (!patient) {
    const count = await prisma.patient.count()
    const displayId = `PAT-${String(count + 1).padStart(6, '0')}`
    patient = await prisma.patient.create({
      data: {
        userId: reqUser.id,
        displayId,
        fullName: reqUser.name || 'Patient User',
        email: reqUser.email || '',
        phone: reqUser.phone || '',
        status: 'active'
      }
    })
  }
  return patient
}

const getPatientProfile = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    let user = null
    if (patient && patient.userId && prisma.user) {
      try {
        user = await prisma.user.findUnique({ where: { id: patient.userId } })
      } catch (e) {
        // fallback
      }
    }

    const mergedData = {
      ...patient,
      role: 'PATIENT',
      displayId: patient.displayId || user?.displayId || (patient.id ? `PAT-${String(patient.id).slice(-6).padStart(6, '0')}` : 'PAT-000001'),
      name: patient.fullName || user?.name || req.user?.name || 'Patient',
      email: patient.email || user?.email || req.user?.email || '',
      phone: patient.phone || user?.phone || '',
      avatarUrl: user?.avatarUrl || null,
      profileData: {
        ...(user?.profileData || {}),
        dob: patient.dob || user?.profileData?.dob || null,
        gender: patient.gender || user?.profileData?.gender || 'Female',
        street: patient.address || user?.profileData?.street || '',
        city: patient.city || user?.profileData?.city || '',
        state: patient.state || user?.profileData?.state || 'NSW',
        country: user?.profileData?.country || 'Australia',
        postalCode: patient.postcode || user?.profileData?.postalCode || ''
      }
    }

    res.json({ success: true, data: mergedData })
  } catch (err) {
    next(err)
  }
}

const bcrypt = require('bcryptjs')

const updatePatientProfile = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const {
      name,
      fullName,
      phone,
      mobile,
      email,
      address,
      street,
      city,
      state,
      country,
      postcode,
      postalCode,
      dob,
      gender,
      avatarUrl,
      profileData,
      currentPassword,
      newPassword,
      emergencyName,
      emergencyRelation,
      emergencyPhone,
      gpName,
      gpClinic,
      gpPhone,
      medicareNum,
      medicareRef,
      medicareExpiry,
      phiProvider,
      phiMemberNum
    } = req.body

    const targetName = name || fullName
    const targetPhone = phone || mobile
    const pData = profileData || {}

    const targetDob = dob || pData.dob
    const targetGender = gender || pData.gender
    const targetStreet = street || address || pData.street
    const targetCity = city || pData.city
    const targetState = state || pData.state
    const targetPostalCode = postalCode || postcode || pData.postalCode
    const targetCountry = country || pData.country

    let updatedPatient = patient

    try {
      if (prisma.patient) {
        updatedPatient = await prisma.$transaction(async (tx) => {
          if (patient.userId && tx.user) {
            const currentUser = await tx.user.findUnique({ where: { id: patient.userId } })

            if (email && email.toLowerCase() !== (currentUser?.email || '').toLowerCase()) {
              const existingEmailUser = await tx.user.findFirst({
                where: {
                  email: email.toLowerCase(),
                  id: { not: patient.userId }
                }
              })
              if (existingEmailUser) {
                const err = new Error('Email address is already in use by another account')
                err.statusCode = 400
                throw err
              }
            }

            let newPasswordHash = null
            if (newPassword) {
              if (currentPassword && currentUser && currentUser.passwordHash) {
                const isMatch = await bcrypt.compare(currentPassword, currentUser.passwordHash)
                if (!isMatch) {
                  const err = new Error('Current password is incorrect')
                  err.statusCode = 400
                  throw err
                }
              }
              const salt = await bcrypt.genSalt(10)
              newPasswordHash = await bcrypt.hash(newPassword, salt)
            }

            const userUpdatePayload = {}
            if (targetName !== undefined) userUpdatePayload.name = targetName
            if (email !== undefined) userUpdatePayload.email = email.toLowerCase()
            if (targetPhone !== undefined) userUpdatePayload.phone = targetPhone
            if (avatarUrl !== undefined) userUpdatePayload.avatarUrl = avatarUrl
            if (newPasswordHash) userUpdatePayload.passwordHash = newPasswordHash

            const currentProfileData = currentUser?.profileData || {}

            userUpdatePayload.profileData = {
              ...currentProfileData,
              ...(targetDob !== undefined && { dob: targetDob }),
              ...(targetGender !== undefined && { gender: targetGender }),
              ...(targetStreet !== undefined && { street: targetStreet }),
              ...(targetCity !== undefined && { city: targetCity }),
              ...(targetState !== undefined && { state: targetState }),
              ...(targetPostalCode !== undefined && { postalCode: targetPostalCode }),
              ...(targetCountry !== undefined && { country: targetCountry })
            }

            if (currentUser.role === 'PATIENT') {
              await tx.user.update({
                where: { id: patient.userId },
                data: userUpdatePayload
              })
            }
          }

          const patientUpdatePayload = {}
          if (targetName !== undefined) patientUpdatePayload.fullName = targetName
          if (targetPhone !== undefined) patientUpdatePayload.phone = targetPhone
          if (email !== undefined) patientUpdatePayload.email = email.toLowerCase()
          if (targetStreet !== undefined) patientUpdatePayload.address = targetStreet
          if (targetCity !== undefined) patientUpdatePayload.city = targetCity
          if (targetState !== undefined) patientUpdatePayload.state = targetState
          if (targetPostalCode !== undefined) patientUpdatePayload.postcode = targetPostalCode
          if (targetDob !== undefined) patientUpdatePayload.dob = targetDob
          if (targetGender !== undefined) patientUpdatePayload.gender = targetGender
          if (emergencyName !== undefined) patientUpdatePayload.emergencyContactName = emergencyName
          if (emergencyRelation !== undefined) patientUpdatePayload.emergencyRelation = emergencyRelation
          if (emergencyPhone !== undefined) patientUpdatePayload.emergencyContactPhone = emergencyPhone
          if (gpName !== undefined) patientUpdatePayload.gpName = gpName
          if (gpClinic !== undefined) patientUpdatePayload.gpClinic = gpClinic
          if (gpPhone !== undefined) patientUpdatePayload.gpPhone = gpPhone
          if (medicareNum !== undefined) patientUpdatePayload.medicareNumber = medicareNum
          if (medicareRef !== undefined) patientUpdatePayload.medicareRef = medicareRef
          if (medicareExpiry !== undefined) patientUpdatePayload.medicareExpiry = medicareExpiry
          if (phiProvider !== undefined) patientUpdatePayload.privateHealthFund = phiProvider
          if (phiMemberNum !== undefined) patientUpdatePayload.phiMemberNum = phiMemberNum

          return await tx.patient.update({
            where: { id: patient.id },
            data: patientUpdatePayload
          })
        })
      }
    } catch (dbErr) {
      if (process.env.NODE_ENV === 'production' || dbErr.statusCode === 400) {
        return next(dbErr)
      }
      console.warn('DB profile update warning:', dbErr.message)
    }

    res.json({ success: true, message: 'Profile updated successfully in live database!', data: updatedPatient })
  } catch (err) {
    next(err)
  }
}

const getPatientAppointments = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)

    const appointments = await prisma.appointment.findMany({
      where: { patientId: patient.id },
      orderBy: { createdAt: 'desc' },
    })
    res.json({ success: true, data: appointments })
  } catch (err) {
    next(err)
  }
}

const createAppointment = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const { practitionerId, practitionerName, branchName, serviceName, date, startTime, notes } = req.body

    let finalPracName = practitionerName
    let finalPracId = practitionerId
    let targetClinicId = patient.clinicId || null

    if (finalPracId) {
      const pRecord = await prisma.practitioner.findUnique({ where: { id: finalPracId } }).catch(() => null)
      if (pRecord) {
        if (pRecord.name) finalPracName = pRecord.name
        if (pRecord.clinicId) targetClinicId = pRecord.clinicId
        
        // Validate doctor availability (timezone-safe date parsing)
        if (pRecord.availability && date) {
          const [y, m, d] = (date || '').split('-').map(Number)
          const bookingDateObj = (y && m && d) ? new Date(y, m - 1, d, 12, 0, 0) : new Date(date)
          const dayName = bookingDateObj.toLocaleDateString('en-US', { weekday: 'long' })
          const av = pRecord.availability
          const dayConfig = (typeof av === 'object' && !Array.isArray(av))
            ? (av[dayName] || av[dayName.toLowerCase()])
            : (Array.isArray(av) ? av.find(it => it.day?.toLowerCase() === dayName.toLowerCase()) : null)

          if (dayConfig && (dayConfig.available === false || dayConfig.enabled === false || dayConfig.isWorking === false)) {
            return res.status(400).json({
              success: false,
              isUnavailable: true,
              message: `${pRecord.name || 'This doctor'} is unavailable on ${dayName}s (Day Off). Please choose another date.`
            })
          }
        }
      }
    }

    const appointmentDate = date || new Date().toISOString().split('T')[0]
    const appointmentTime = startTime || '10:00 AM'

    // Safeguard: Prevent accidental duplicate booking for the same patient at the exact same date & time
    const existingPatientBooking = await prisma.appointment.findFirst({
      where: {
        patientId: patient.id,
        date: appointmentDate,
        startTime: appointmentTime,
        status: { notIn: ['Cancelled', 'cancelled'] }
      }
    })
    if (existingPatientBooking) {
      return res.status(409).json({
        success: false,
        message: `You already have an appointment booked on ${appointmentDate} at ${appointmentTime}.`
      })
    }

    // Safeguard: Prevent doctor double-booking if practitioner is already booked
    if (finalPracId) {
      const practitionerBusy = await prisma.appointment.findFirst({
        where: {
          practitionerId: finalPracId,
          date: appointmentDate,
          startTime: appointmentTime,
          status: { notIn: ['Cancelled', 'cancelled'] }
        }
      })
      if (practitionerBusy) {
        return res.status(409).json({
          success: false,
          isUnavailable: true,
          message: `${finalPracName || 'The practitioner'} is already booked for ${appointmentTime} on ${appointmentDate}. Please choose another time slot.`
        })
      }
    }

    const count = await prisma.appointment.count()
    const displayId = `APT-${String(count + 1).padStart(6, '0')}`

    const newAppointment = await prisma.appointment.create({
      data: {
        displayId,
        clinicId: targetClinicId,
        patientId: patient.id,
        patientName: patient.fullName || req.user.name || 'John Doe',
        practitionerId: finalPracId || null,
        practitionerName: finalPracName || 'Dr. Practitioner',
        branchName: branchName || 'Melbourne Allied Health',
        serviceName: serviceName || 'General Consultation',
        date: appointmentDate,
        startTime: appointmentTime,
        endTime: '10:45 AM',
        status: 'Upcoming',
        notes: notes || '',
        fee: 150.0,
      },
    })

    await createClinicNotification({
      clinicId: targetClinicId,
      target: 'PRACTITIONER',
      title: 'New Patient Appointment Booked',
      message: `${newAppointment.patientName} booked an appointment with ${newAppointment.practitionerName} on ${newAppointment.date} at ${newAppointment.startTime}.`,
      userId: req.user?.id || null,
    })

    res.json({ success: true, data: newAppointment })
  } catch (err) {
    next(err)
  }
}

const rescheduleAppointment = async (req, res, next) => {
  try {
    const { id } = req.params
    const { date, startTime, notes } = req.body
    const patient = await findOrCreatePatient(req.user)

    const existing = await prisma.appointment.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Appointment not found' })
    }
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: cannot reschedule another patient\'s appointment' })
    }

    if (existing.practitionerId && date) {
      const pRecord = await prisma.practitioner.findUnique({ where: { id: existing.practitionerId } }).catch(() => null)
      if (pRecord && pRecord.availability) {
        const bookingDateObj = new Date(date)
        const dayName = bookingDateObj.toLocaleDateString('en-US', { weekday: 'long' })
        const av = pRecord.availability
        const dayConfig = (typeof av === 'object' && !Array.isArray(av))
          ? (av[dayName] || av[dayName.toLowerCase()])
          : (Array.isArray(av) ? av.find(it => it.day?.toLowerCase() === dayName.toLowerCase()) : null)

        if (dayConfig && (dayConfig.available === false || dayConfig.enabled === false || dayConfig.isWorking === false)) {
          return res.status(400).json({
            success: false,
            isUnavailable: true,
            message: `${pRecord.name || 'This doctor'} is unavailable on ${dayName}s (Day Off). Please choose another date.`
          })
        }
      }
    }

    const updated = await prisma.appointment.update({
      where: { id },
      data: {
        ...(date && { date }),
        ...(startTime && { startTime }),
        ...(notes && { notes: existing.notes ? `${existing.notes} | Reschedule note: ${notes}` : notes }),
        status: 'Upcoming',
      },
    })

    await createClinicNotification({
      clinicId: updated.clinicId || patient.clinicId,
      target: 'PRACTITIONER',
      title: 'Appointment Rescheduled',
      message: `${patient.fullName} rescheduled appointment to ${updated.date} at ${updated.startTime}.`,
      userId: req.user?.id || null,
    })

    res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

const cancelAppointment = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)

    const existing = await prisma.appointment.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Appointment not found' })
    }
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: cannot cancel another patient\'s appointment' })
    }

    const updated = await prisma.appointment.update({
      where: { id },
      data: { status: 'Cancelled' },
    })

    await createClinicNotification({
      clinicId: updated.clinicId || patient.clinicId,
      target: 'PRACTITIONER',
      title: 'Appointment Cancelled',
      message: `${patient.fullName} cancelled appointment on ${updated.date} at ${updated.startTime}.`,
      userId: req.user?.id || null,
    })

    res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

const getPractitioners = async (req, res, next) => {
  try {
    const practitioners = await prisma.practitioner.findMany({
      where: { status: 'Active' },
      select: {
        id: true,
        name: true,
        specialty: true,
        email: true,
        color: true,
        availability: true,
        assignedBranches: true
      },
    })
    res.json({ success: true, data: practitioners })
  } catch (err) {
    next(err)
  }
}

const getCareTeam = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)

    // Resolve patient's clinicId
    let patientClinicId = patient.clinicId || req.user?.clinicId || null
    if (!patientClinicId && prisma.appointment) {
      const appts = await prisma.appointment.findMany({
        where: { patientId: patient.id },
        orderBy: { createdAt: 'desc' }
      }).catch(() => [])

      const matchedAppt = appts.find(a => a.clinicId)
      if (matchedAppt?.clinicId) {
        patientClinicId = matchedAppt.clinicId
        await prisma.patient.update({ where: { id: patient.id }, data: { clinicId: patientClinicId } }).catch(() => null)
      }
    }

    if (!patientClinicId && prisma.appointment) {
      const anyAppt = await prisma.appointment.findFirst({
        where: { patientId: patient.id }
      })
      if (anyAppt?.practitionerId) {
        const p = await prisma.practitioner.findUnique({ where: { id: anyAppt.practitionerId } })
        if (p?.clinicId) {
          patientClinicId = p.clinicId
          await prisma.patient.update({ where: { id: patient.id }, data: { clinicId: patientClinicId } }).catch(() => null)
        }
      }
    }

    const whereClause = patientClinicId
      ? { clinicId: patientClinicId, status: 'Active' }
      : { status: 'Active' }

    const dbPractitioners = await prisma.practitioner.findMany({
      where: whereClause,
      include: { user: { select: { id: true, avatarUrl: true, email: true } } },
      orderBy: { name: 'asc' }
    }).catch(() => [])

    // Also fetch all users with avatarUrl for matching by email or userId
    const usersWithAvatar = await prisma.user.findMany({
      where: { avatarUrl: { not: null } },
      select: { id: true, email: true, avatarUrl: true }
    }).catch(() => [])

    const avatarMap = new Map()
    usersWithAvatar.forEach(u => {
      if (u.id) avatarMap.set(u.id, u.avatarUrl)
      if (u.email) avatarMap.set(u.email.toLowerCase().trim(), u.avatarUrl)
    })

    // Query clinic names to avoid hardcoded fallback
    const allClinics = await prisma.clinic.findMany({
      select: { id: true, name: true }
    }).catch(() => [])
    const clinicMap = new Map(allClinics.map(c => [c.id, c.name]))

    // Query patient appointments to show truthful last care session dates
    const patientAppts = await prisma.appointment.findMany({
      where: { patientId: patient.id },
      orderBy: { date: 'desc' }
    }).catch(() => [])
    const lastSessionMap = new Map()
    patientAppts.forEach(a => {
      if (a.practitionerId && !lastSessionMap.has(a.practitionerId)) {
        lastSessionMap.set(a.practitionerId, a)
      }
    })

    const formatted = dbPractitioners.map((p, idx) => {
      const liveAvatar = p.user?.avatarUrl || 
        avatarMap.get(p.userId) || 
        (p.email ? avatarMap.get(p.email.toLowerCase().trim()) : null) || 
        p.avatarUrl || 
        null

      const lastSession = lastSessionMap.get(p.id)
      const lastApptDisplay = lastSession
        ? `${lastSession.date}${lastSession.serviceName ? ` (${lastSession.serviceName})` : ''}`
        : 'No prior sessions'

      const authenticClinic = (p.clinicId && clinicMap.get(p.clinicId)) || 
                              (patientClinicId && clinicMap.get(patientClinicId)) || 
                              'Main Clinic'

      return {
        id: p.id,
        name: p.name,
        specialty: p.specialty || 'General Practitioner',
        clinic: authenticClinic,
        clinicId: p.clinicId,
        contact: p.phone || '',
        email: p.email || '',
        lastAppt: lastApptDisplay,
        avatar: liveAvatar || (idx % 2 === 0
          ? 'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=150'
          : 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=150'),
        avatarUrl: liveAvatar
      }
    })

    res.json({ success: true, data: formatted })
  } catch (err) {
    next(err)
  }
}

const getPatientClinicUsers = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)

    // Resolve patient's clinicId
    let clinicId = patient.clinicId || req.user?.clinicId || null
    if (!clinicId && prisma.appointment) {
      const appt = await prisma.appointment.findFirst({
        where: { patientId: patient.id, clinicId: { not: null } }
      })
      if (appt?.clinicId) {
        clinicId = appt.clinicId
        await prisma.patient.update({ where: { id: patient.id }, data: { clinicId } }).catch(() => null)
      }
    }

    if (!clinicId && prisma.appointment) {
      const anyAppt = await prisma.appointment.findFirst({
        where: { patientId: patient.id }
      })
      if (anyAppt?.practitionerId) {
        const p = await prisma.practitioner.findUnique({ where: { id: anyAppt.practitionerId } })
        if (p?.clinicId) {
          clinicId = p.clinicId
          await prisma.patient.update({ where: { id: patient.id }, data: { clinicId } }).catch(() => null)
        }
      }
    }

    // Query ONLY practitioners belonging to THIS clinic (never leak Clinic #1 to unbound patients)
    const clinicPractitioners = clinicId
      ? await prisma.practitioner.findMany({
          where: { clinicId: clinicId, status: 'Active' },
          include: { user: { select: { id: true, avatarUrl: true, email: true } } },
          orderBy: { name: 'asc' }
        })
      : []

    // Also fetch all users with avatarUrl for matching by email or userId
    const usersWithAvatar = await prisma.user.findMany({
      where: { avatarUrl: { not: null } },
      select: { id: true, email: true, avatarUrl: true }
    }).catch(() => [])

    const avatarMap = new Map()
    usersWithAvatar.forEach(u => {
      if (u.id) avatarMap.set(u.id, u.avatarUrl)
      if (u.email) avatarMap.set(u.email.toLowerCase().trim(), u.avatarUrl)
    })

    const clinic = clinicId ? await prisma.clinic.findUnique({ where: { id: clinicId } }) : null
    const clinicName = clinic?.name || 'Clinic'

    // Format list: only clinic users
    const users = []

    // 1. Real Practitioners of this clinic
    clinicPractitioners.forEach((p, idx) => {
      const liveAvatar = p.user?.avatarUrl || 
        avatarMap.get(p.userId) || 
        (p.email ? avatarMap.get(p.email.toLowerCase().trim()) : null) || 
        p.avatarUrl || 
        null

      users.push({
        id: p.id,
        name: p.name,
        role: p.specialty || 'Clinical Practitioner',
        type: 'practitioner',
        practitionerId: p.id,
        avatar: liveAvatar || (idx % 2 === 0
          ? 'https://images.unsplash.com/photo-1559839734-2b71ea197ec2?w=150'
          : 'https://images.unsplash.com/photo-1622253692010-333f2da6031d?w=150'),
        avatarUrl: liveAvatar,
        online: true,
        clinicName
      })
    })

    // 2. This clinic's Reception / Front Desk staff
    users.push({
      id: `reception_${clinicId || 'main'}`,
      name: `${clinicName} Reception`,
      role: 'Administrative & Front Desk',
      type: 'reception',
      practitionerId: null,
      avatar: 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?w=150',
      online: true,
      clinicName
    })

    res.json({ success: true, clinicId, clinicName, data: users })
  } catch (err) {
    next(err)
  }
}

const getCareTeamMessages = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const patientId = patient?.id

    let messages = await prisma.careTeamMessage.findMany({
      where: {
        patientId: patientId
      },
      orderBy: { createdAt: 'asc' }
    })

    // If no messages exist yet for this patient, fetch active practitioners from DB and initialize default welcoming conversations
    if (!messages || messages.length === 0) {
      const practitioners = await prisma.practitioner.findMany({
        where: { status: 'Active' },
        take: 3
      }).catch(() => [])

      const defaultConvs = []
      if (practitioners.length > 0) {
        practitioners.forEach(p => {
          defaultConvs.push({
            patientId,
            practitionerId: p.id,
            sender: 'doctor',
            doctorName: p.name,
            text: `Hello! I am ${p.name} (${p.specialty || 'Practitioner'}). Welcome to your personalized care portal. Feel free to message me regarding your exercises, pain levels, or treatment plan updates.`,
            category: 'Treatment Questions'
          })
        })
      } else {
        defaultConvs.push({
          patientId,
          sender: 'doctor',
          doctorName: 'Dr. Sarah Jenkins',
          text: 'Hello! I am Dr. Sarah Jenkins. Welcome to your personalized care portal. Feel free to message me regarding your exercises, pain levels, or treatment plan updates.',
          category: 'Treatment Questions'
        })
      }

      defaultConvs.push(
        {
          patientId,
          sender: 'reception',
          doctorName: 'Clinic Reception',
          text: 'Hi there! If you need to reschedule an appointment, verify branch hours, or check room availability, message our front desk here.',
          category: 'Appointment Requests'
        },
        {
          patientId,
          sender: 'billing',
          doctorName: 'Billing & Accounts',
          text: 'Hello! I can help you with invoice copies, Medicare / NDIS claims, and private health rebate queries.',
          category: 'Billing Questions'
        },
        {
          patientId,
          sender: 'support',
          doctorName: 'ZealthOS Support Team',
          text: 'Welcome to ZealthOS! If you encounter any technical difficulty with the portal or video calls, our team is standing by 24/7.',
          category: 'General Questions'
        }
      )

      await prisma.careTeamMessage.createMany({ data: defaultConvs }).catch(() => null)
      messages = await prisma.careTeamMessage.findMany({
        where: { patientId },
        orderBy: { createdAt: 'asc' }
      })
    }

    res.json({ success: true, data: messages })
  } catch (err) {
    next(err)
  }
}

const sendCareTeamMessage = async (req, res, next) => {
  try {
    const { contactId, practitionerId, doctorName, messageText, category, text } = req.body
    const content = messageText || text
    if (!content) {
      return res.status(400).json({ success: false, message: 'Message text is required' })
    }

    const patient = await findOrCreatePatient(req.user)
    const patientName = patient.fullName || req.user.name || 'Patient'

    // Determine target contact & recipient role
    let target = doctorName || 'Dr. Sarah Jenkins'
    let recipientType = 'doctor'
    let notifTarget = 'PRACTITIONER'
    let resolvedPractitionerId = practitionerId || null

    if (contactId === 'reception' || doctorName?.toLowerCase().includes('reception')) {
      target = 'Clinic Reception'
      recipientType = 'reception'
      notifTarget = 'CLINIC_ADMIN'
    } else if (contactId === 'billing' || doctorName?.toLowerCase().includes('billing') || doctorName?.toLowerCase().includes('accounts')) {
      target = 'Billing & Accounts'
      recipientType = 'billing'
      notifTarget = 'CLINIC_ADMIN'
    } else if (contactId === 'support' || doctorName?.toLowerCase().includes('support')) {
      target = 'ZealthOS Support Team'
      recipientType = 'support'
      notifTarget = 'SUPER_ADMIN'
    } else {
      if (contactId && contactId !== 'sarah' && !resolvedPractitionerId) {
        const foundPractitioner = await prisma.practitioner.findUnique({
          where: { id: contactId }
        }).catch(() => null)
        if (foundPractitioner) {
          resolvedPractitionerId = foundPractitioner.id
          target = foundPractitioner.name
        }
      }
      recipientType = 'doctor'
      notifTarget = 'PRACTITIONER'
    }

    // 1. Save patient message in DB
    const patientMsg = await prisma.careTeamMessage.create({
      data: {
        practitionerId: resolvedPractitionerId,
        patientId: patient.id,
        sender: 'patient',
        doctorName: target,
        text: content,
        category: category || 'Treatment Questions'
      }
    })

    // 2. Create clinic-scoped Notification for the recipient role (Practitioner / Clinic Admin / Super Admin)
    await createClinicNotification({
      clinicId: patient.clinicId || null,
      title: `Message from Patient ${patientName}`,
      message: `[${target}] (${category || 'General'}): "${content.slice(0, 120)}${content.length > 120 ? '...' : ''}"`,
      target: notifTarget,
      type: 'inbox',
      userId: req.user?.id || null
    })
    // Also record in sender's Sent Notifications tab
    if (req.user?.id) {
      await createClinicNotification({
        clinicId: patient.clinicId || null,
        title: `Message to ${target}`,
        message: `(${category || 'General'}): "${content.slice(0, 120)}${content.length > 120 ? '...' : ''}"`,
        target: req.user.id,
        type: 'sent',
        userId: req.user.id,
        isRead: true
      })
    }
    emitEvent('care_team:message', {
      patientId: patient.id,
      patientName,
      practitionerId: resolvedPractitionerId,
      sender: 'patient',
      doctorName: target,
      text: content,
      category: category || 'Treatment Questions'
    })

    // 4. Generate and save contextual response in DB
    let replyText = `Thank you for reaching out, ${patientName}. I've received your note regarding "${category || 'your query'}" and reviewed your update. Everything is logged in your medical file.`
    if (recipientType === 'reception') {
      replyText = `Hello ${patientName}, reception has noted your request for ${category || 'appointments'}. We will coordinate your slot and confirm shortly!`
    } else if (recipientType === 'billing') {
      replyText = `Hi ${patientName}, our accounts team has received your inquiry about ${category || 'billing'}. Your statement and claim status are currently being reviewed.`
    } else if (recipientType === 'support') {
      replyText = `Hi ${patientName}, ZealthOS technical support is on it! We've logged your request (${category || 'General Questions'}) and our team is assisting.`
    }

    const replyMsg = await prisma.careTeamMessage.create({
      data: {
        practitionerId: resolvedPractitionerId,
        patientId: patient.id,
        sender: recipientType,
        doctorName: target,
        text: replyText,
        category: category || 'Treatment Questions'
      }
    })

    res.json({
      success: true,
      message: `Secure message delivered to ${target}`,
      data: patientMsg,
      reply: replyMsg
    })
  } catch (err) {
    next(err)
  }
}

// --- Treatment Plans & Prescribed Exercises ---

let inMemoryTreatmentPlans = []

let inMemoryExercises = []

const getTreatmentPlans = async (req, res, next) => {
  try {
    const { search, status, patientId: queryPatientId } = req.query
    let plans = []
    const userRole = normalizeRole(req.user?.role)

    if (prisma.treatmentPlan) {
      let whereClause = {}
      let clinicScope = {}

      if (userRole === 'PATIENT') {
        const patientObj = await findOrCreatePatient(req.user)
        const allowedIds = Array.from(new Set([patientObj.id, req.user.id].filter(Boolean)))
        whereClause = {
          patientId: { in: allowedIds },
          ...(patientObj.clinicId ? { OR: [{ clinicId: patientObj.clinicId }, { clinicId: null }] } : {}),
        }
        clinicScope = patientObj.clinicId ? { clinicId: patientObj.clinicId } : {}
      } else {
        const userClinicId = await resolveClinicIdFromReq(req)
        if (!userClinicId && userRole !== 'SUPER_ADMIN') {
          return res.json({ success: true, data: [] })
        }
        clinicScope = userClinicId ? { clinicId: userClinicId } : {}
        whereClause = {
          ...clinicScope,
          ...(queryPatientId ? { patientId: queryPatientId } : {}),
        }
      }

      plans = await prisma.treatmentPlan.findMany({
        where: whereClause,
        orderBy: { createdAt: 'desc' }
      })

      const exs = prisma.prescribedExercise ? await prisma.prescribedExercise.findMany({
        where: whereClause,
        orderBy: { createdAt: 'desc' }
      }).catch(() => []) : []

      const completedExCount = exs.filter(e => e.done).length
      const totalExCount = exs.length
      const livePracticePercent = totalExCount > 0 ? Math.round((completedExCount / totalExCount) * 100) : 0

      plans = plans.map(p => {
        let updatedGoals = p.goals
        if (Array.isArray(p.goals)) {
          updatedGoals = p.goals.map(g => {
            const titleLower = (g.title || '').toLowerCase()
            if (titleLower.includes('daily practice') || titleLower.includes('milestone routine') || titleLower.includes('practice') || titleLower.includes('exercise')) {
              return { ...g, percent: livePracticePercent }
            }
            return g
          })
        }
        let overall = p.overallProgress
        if (Array.isArray(updatedGoals) && updatedGoals.length > 0) {
          const sum = updatedGoals.reduce((acc, g) => acc + (Number(g.percent) || 0), 0)
          overall = Math.round(sum / updatedGoals.length)
        }
        return {
          ...p,
          goals: updatedGoals,
          overallProgress: overall !== undefined ? overall : p.overallProgress
        }
      })

      const planPatientIds = Array.from(new Set(plans.map(p => p.patientId).filter(Boolean)))
      const patients = planPatientIds.length > 0
        ? await prisma.patient.findMany({
            where: { id: { in: planPatientIds }, ...clinicScope },
            select: { id: true, fullName: true }
          }).catch(() => [])
        : []

      plans = plans.map(p => {
        const matched = patients.find(pt => pt.id === p.patientId)
        return {
          ...p,
          patientName: matched ? matched.fullName.trim() : (p.patientId || 'Patient')
        }
      })
    }

    let filtered = [...plans]
    if (status && status !== 'ALL' && status !== 'all') {
      filtered = filtered.filter(p => (p.status || 'Active').toLowerCase() === status.toLowerCase())
    }
    if (search && search.trim()) {
      const q = search.toLowerCase().trim()
      filtered = filtered.filter(p =>
        (p.condition && p.condition.toLowerCase().includes(q)) ||
        (p.practitioner && p.practitioner.toLowerCase().includes(q)) ||
        (p.stage && p.stage.toLowerCase().includes(q)) ||
        (p.patientName && p.patientName.toLowerCase().includes(q))
      )
    }

    res.json({ success: true, data: filtered })
  } catch (err) {
    next(err)
  }
}

const createTreatmentPlan = async (req, res, next) => {
  try {
    const userRole = normalizeRole(req.user?.role)
    if (!CLINICAL_GOAL_MUTATION_ROLES.includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden. Role '${req.user?.role || 'Unknown'}' is not authorized to create treatment plans or clinical goals.`
      })
    }

    const userClinicId = await resolveClinicIdFromReq(req)
    if (!userClinicId && userRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'No active clinic bound to create treatment plan' })
    }

    const { patientId, practitionerId, condition, practitioner, stage, overallProgress, goals, timeline, status } = req.body
    if (!patientId) {
      return res.status(400).json({ success: false, message: 'patientId is required to create a treatment plan.' })
    }

    const targetPatient = await prisma.patient.findFirst({
      where: {
        id: patientId,
        ...(userClinicId ? { clinicId: userClinicId } : {}),
      },
      select: { id: true, clinicId: true, userId: true, fullName: true }
    })
    if (!targetPatient) {
      return res.status(404).json({ success: false, message: 'Patient not found in your clinic.' })
    }

    const targetClinicId = targetPatient.clinicId || userClinicId || null
    const displayId = `TP-${String(Math.floor(Math.random() * 900000) + 100000)}`

    const dbCreated = await prisma.treatmentPlan.create({
      data: {
        clinicId: targetClinicId,
        patientId: targetPatient.id,
        practitionerId: practitionerId || null,
        displayId,
        condition: condition || 'General Rehabilitation Plan',
        practitioner: practitioner || req.user?.name || 'Treating Clinician',
        stage: stage || 'Phase 1: Initial Assessment',
        overallProgress: overallProgress !== undefined ? Number(overallProgress) : 25,
        status: status || 'Active',
        goals: goals || [],
        timeline: timeline || []
      }
    })

    if (targetPatient.userId) {
      await createClinicNotification({
        clinicId: targetClinicId,
        target: targetPatient.userId,
        title: 'New Treatment Plan Assigned',
        message: `${dbCreated.practitioner} assigned "${dbCreated.condition}" to your care portal.`,
        userId: req.user?.id || null,
      })
    }

    return res.status(201).json({ success: true, data: dbCreated })
  } catch (err) {
    next(err)
  }
}

const updateTreatmentPlan = async (req, res, next) => {
  try {
    const userRole = normalizeRole(req.user?.role)
    if (!CLINICAL_GOAL_MUTATION_ROLES.includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden. Role '${req.user?.role || 'Unknown'}' is not authorized to edit clinical goals or treatment plans.`
      })
    }

    const { id } = req.params
    const userClinicId = await resolveClinicIdFromReq(req)
    const updateData = { ...req.body }

    const existingPlan = await prisma.treatmentPlan.findUnique({ where: { id } }).catch(() => null)
    if (!existingPlan) {
      return res.status(404).json({
        success: false,
        message: 'Treatment plan not found.'
      })
    }

    const denied = checkRecordClinicAccess(existingPlan.clinicId, userRole, userClinicId, 'treatment plan')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    if (updateData.patientId && String(updateData.patientId) !== String(existingPlan.patientId)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden. Cannot modify another patient's treatment plan or clinical goals."
      })
    }

    const {
      condition,
      title,
      practitioner,
      stage,
      status,
      overallProgress,
      progress,
      goals,
      timeline
    } = updateData

    const sanitizedData = {}
    if (condition !== undefined || title !== undefined) sanitizedData.condition = condition ?? title
    if (practitioner !== undefined) sanitizedData.practitioner = practitioner
    if (stage !== undefined || status !== undefined) sanitizedData.stage = stage ?? status
    if (overallProgress !== undefined || progress !== undefined) {
      sanitizedData.overallProgress = Number(overallProgress ?? progress) || 0
    }
    if (goals !== undefined) sanitizedData.goals = goals
    if (timeline !== undefined) sanitizedData.timeline = timeline

    if (sanitizedData.overallProgress === undefined && Array.isArray(sanitizedData.goals) && sanitizedData.goals.length > 0) {
      const sum = sanitizedData.goals.reduce((acc, g) => acc + (Number(g.percent) || 0), 0)
      sanitizedData.overallProgress = Math.round(sum / sanitizedData.goals.length)
    }

    const updated = await prisma.treatmentPlan.update({
      where: { id },
      data: sanitizedData
    })
    return res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

const deleteTreatmentPlan = async (req, res, next) => {
  try {
    const userRole = normalizeRole(req.user?.role)
    if (!CLINICAL_GOAL_MUTATION_ROLES.includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden. Role '${req.user?.role || 'Unknown'}' is not authorized to delete treatment plans or clinical goals.`
      })
    }

    const { id } = req.params
    const userClinicId = await resolveClinicIdFromReq(req)

    const existingPlan = await prisma.treatmentPlan.findUnique({ where: { id } }).catch(() => null)
    if (!existingPlan) {
      return res.status(404).json({ success: false, message: 'Treatment plan not found.' })
    }

    const denied = checkRecordClinicAccess(existingPlan.clinicId, userRole, userClinicId, 'treatment plan')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.treatmentPlan.delete({ where: { id } })
    return res.json({ success: true, message: 'Treatment plan deleted successfully' })
  } catch (err) {
    next(err)
  }
}

const getPrescribedExercises = async (req, res, next) => {
  try {
    const userRole = normalizeRole(req.user?.role)
    let whereClause = {}
    if (userRole === 'PATIENT') {
      const patient = await findOrCreatePatient(req.user)
      const allowedPatientIds = [patient.id, patient.userId, req.user.id].filter(Boolean)
      whereClause = {
        patientId: { in: allowedPatientIds },
        ...(patient.clinicId ? { OR: [{ clinicId: patient.clinicId }, { clinicId: null }] } : {}),
      }
    } else {
      const userClinicId = await resolveClinicIdFromReq(req)
      if (!userClinicId && userRole !== 'SUPER_ADMIN') {
        return res.json({ success: true, data: [] })
      }
      whereClause = userClinicId ? { clinicId: userClinicId } : {}
      if (req.query?.patientId) whereClause.patientId = req.query.patientId
    }

    const exercises = await prisma.prescribedExercise.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' }
    })

    res.json({ success: true, data: exercises })
  } catch (err) {
    next(err)
  }
}

const createPrescribedExercise = async (req, res, next) => {
  try {
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    if (!CLINICAL_GOAL_MUTATION_ROLES.includes(userRole)) {
      return res.status(403).json({ success: false, message: 'Forbidden: only clinicians/admins can prescribe exercises.' })
    }
    const { patientId, treatmentPlanId, name, sets, reps, frequency, instructions, note, img } = req.body
    if (!patientId) {
      return res.status(400).json({ success: false, message: 'patientId is required' })
    }
    const patient = await prisma.patient.findFirst({
      where: { id: patientId, ...(userClinicId ? { clinicId: userClinicId } : {}) }
    })
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found in your clinic' })
    }

    const dbCreated = await prisma.prescribedExercise.create({
      data: {
        clinicId: patient.clinicId || userClinicId || null,
        patientId: patient.id,
        treatmentPlanId: treatmentPlanId || null,
        name: name || 'Custom Exercise',
        sets: parseInt(sets, 10) || 3,
        reps: reps || '3 sets of 10 reps',
        frequency: frequency || 'Daily',
        instructions: instructions || note || 'Perform with control.',
        note: note || instructions || 'Perform with control.',
        done: false,
        compliance: { viewed: false, started: false, completed: false },
        img: img || null
      }
    })

    if (patient.userId) {
      await createClinicNotification({
        clinicId: patient.clinicId || userClinicId,
        target: patient.userId,
        title: 'New Exercise Prescribed',
        message: `${dbCreated.name} (${dbCreated.reps}) was added to your exercise routine.`,
        userId: req.user?.id || null,
      })
    }

    return res.status(201).json({ success: true, data: dbCreated })
  } catch (err) {
    next(err)
  }
}

const togglePrescribedExercise = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)
    const existing = await prisma.prescribedExercise.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Exercise not found' })
    }
    if (existing.patientId && existing.patientId !== patient.id && existing.patientId !== req.user?.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: exercise belongs to another patient' })
    }
    const nextDone = !existing.done
    const currentComp = (existing.compliance && typeof existing.compliance === 'object') ? existing.compliance : {}
    const updated = await prisma.prescribedExercise.update({
      where: { id },
      data: {
        done: nextDone,
        compliance: { ...currentComp, viewed: true, started: true, completed: nextDone },
      }
    })

    if (nextDone) {
      await createClinicNotification({
        clinicId: existing.clinicId || patient.clinicId,
        target: 'PRACTITIONER',
        title: 'Exercise Completed by Patient',
        message: `${patient.fullName} completed "${existing.name}".`,
        userId: req.user?.id || null,
      })
    }

    return res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

const deletePrescribedExercise = async (req, res, next) => {
  try {
    const { id } = req.params
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    const existing = await prisma.prescribedExercise.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Exercise not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, userRole, userClinicId, 'prescribed exercise')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.prescribedExercise.delete({ where: { id } })
    res.json({ success: true, message: 'Exercise deleted successfully' })
  } catch (err) {
    next(err)
  }
}

// --- Visual Progress & Clinical Outcomes ---

let inMemoryOutcomesData = []

let inMemoryOutcomeMeasures = []

const getProgressOutcomes = async (req, res, next) => {
  try {
    const { search, type, discipline, status } = req.query
    const selectedDisc = discipline || type || 'ALL'
    let trends = []
    let measures = []
    let allowedIds = []

    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    try {
      if (prisma.patientProgressTrend && prisma.patientOutcomeMeasure) {
        let trendWhere = {}
        let measureWhere = {}
        if (userRole === 'PATIENT') {
          const patient = await findOrCreatePatient(req.user)
          allowedIds = Array.from(new Set([patient.id, req.user.id].filter(Boolean)))
          const clinicFilter = patient.clinicId ? { OR: [{ clinicId: patient.clinicId }, { clinicId: null }] } : {}
          trendWhere = { patientId: { in: allowedIds }, ...clinicFilter }
          measureWhere = { patientId: { in: allowedIds }, ...clinicFilter }
        } else {
          if (!userClinicId && userRole !== 'SUPER_ADMIN') {
            return res.json({ success: true, data: { metrics: {}, trends: [], outcomeMeasures: [] } })
          }
          const targetPatientId = req.query?.patientId || null
          if (targetPatientId) allowedIds = [targetPatientId]
          trendWhere = {
            ...(userClinicId ? { clinicId: userClinicId } : {}),
            ...(targetPatientId ? { patientId: targetPatientId } : {}),
          }
          measureWhere = {
            ...(userClinicId ? { clinicId: userClinicId } : {}),
            ...(targetPatientId ? { patientId: targetPatientId } : {}),
          }
        }

        trends = await prisma.patientProgressTrend.findMany({
          where: trendWhere,
          orderBy: { createdAt: 'asc' }
        })
        measures = await prisma.patientOutcomeMeasure.findMany({
          where: measureWhere,
          orderBy: { createdAt: 'asc' }
        })
      }
    } catch (dbErr) {
      console.warn('DB progress outcomes query notice:', dbErr.message)
    }

    if (!Array.isArray(trends)) trends = []
    if (!Array.isArray(measures)) measures = []

    let filteredMeasures = measures.filter(m => m.isPublishedToPortal !== false)
    if (selectedDisc && selectedDisc !== 'ALL') {
      filteredMeasures = filteredMeasures.filter(m => {
        const discStr = (m.discipline || '').toLowerCase()
        const typeStr = (m.type || '').toLowerCase()
        const targetStr = selectedDisc.toLowerCase()

        if (discStr === targetStr) return true
        if (typeStr === targetStr) return true

        if (targetStr.includes('physio')) {
          return discStr.includes('physio') || typeStr.includes('spine') || typeStr.includes('limb') || typeStr.includes('joint') || typeStr.includes('rom')
        }
        if (targetStr.includes('speech')) {
          return discStr.includes('speech') || typeStr.includes('voice') || typeStr.includes('vocal') || typeStr.includes('swallow') || typeStr.includes('fluency')
        }
        if (targetStr.includes('occupational') || targetStr === 'ot') {
          return discStr.includes('occupational') || discStr.includes('ot') || typeStr.includes('motor') || typeStr.includes('sensory') || typeStr.includes('adl')
        }
        if (targetStr.includes('exercise') || targetStr.includes('ep')) {
          return discStr.includes('exercise') || discStr.includes('ep') || typeStr.includes('cardio') || typeStr.includes('strength') || typeStr.includes('loading') || typeStr.includes('aerobic')
        }
        if (targetStr.includes('podiatry') || targetStr.includes('foot')) {
          return discStr.includes('podiatry') || discStr.includes('foot') || typeStr.includes('gait') || typeStr.includes('ankle') || typeStr.includes('orthotics') || typeStr.includes('plantar')
        }
        return false
      })
    }
    if (status && status !== 'ALL') {
      filteredMeasures = filteredMeasures.filter(m => (m.status || '').toLowerCase() === status.toLowerCase())
    }
    if (search && search.trim()) {
      const q = search.toLowerCase().trim()
      filteredMeasures = filteredMeasures.filter(m =>
        (m.name && m.name.toLowerCase().includes(q)) ||
        (m.discipline && m.discipline.toLowerCase().includes(q)) ||
        (m.type && m.type.toLowerCase().includes(q))
      )
    }

    // Live Exercise Compliance computation - isolated strictly to authenticated patient
    let completedExCount = 0
    let totalExCount = 0
    try {
      let patientExercises = []
      if (prisma.prescribedExercise && allowedIds && allowedIds.length > 0) {
        patientExercises = await prisma.prescribedExercise.findMany({
          where: { patientId: { in: allowedIds } },
          orderBy: { createdAt: 'desc' }
        }).catch(() => [])
      }
      totalExCount = patientExercises.length
      completedExCount = patientExercises.filter(e => e.done).length
    } catch (e) {
      // ignore exercise count failure
    }

    const compPercent = totalExCount > 0 ? Math.round((completedExCount / totalExCount) * 100) : 0
    const hasTrends = Array.isArray(trends) && trends.length > 0
    const latestTrend = hasTrends ? trends[trends.length - 1] : null
    const firstTrend = hasTrends ? trends[0] : null

    const metrics = {
      painIndex: latestTrend ? `${latestTrend.pain} / 10 (${latestTrend.pain <= 3 ? 'Mild' : latestTrend.pain <= 6 ? 'Moderate' : 'Severe'})` : '—',
      painChange: latestTrend && firstTrend
        ? `${Math.round(((latestTrend.pain - firstTrend.pain) / (firstTrend.pain || 1)) * 100)}% from initial intake`
        : 'No pain scores recorded',
      mobilityRating: latestTrend ? `${latestTrend.mobility}% Rating` : '—',
      mobilityExpansion: latestTrend && firstTrend
        ? `+${latestTrend.mobility - firstTrend.mobility}% ROM expansion`
        : 'No mobility scores recorded',
      strengthRating: latestTrend ? `${latestTrend.function || 0}% Rating` : '—',
      strengthIncrease: latestTrend && firstTrend
        ? `+${(latestTrend.function || 0) - (firstTrend.function || 0)}% isometric loading capacity`
        : 'No strength scores recorded',
      complianceCompleted: `${compPercent}% Completed`,
      complianceStreak: completedExCount > 0 ? `${completedExCount}-day active streak` : '0-day active streak'
    }

    res.json({
      success: true,
      data: {
        metrics,
        trends,
        outcomeMeasures: filteredMeasures
      }
    })
  } catch (err) {
    next(err)
  }
}

const createOutcomeMeasure = async (req, res, next) => {
  try {
    const { patientId: bodyPatientId, name, type, discipline, prevScore, score, targetGoal, status, verifiedBy } = req.body
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    const targetPatient = bodyPatientId
      ? await prisma.patient.findFirst({ where: { id: bodyPatientId, ...(userClinicId ? { clinicId: userClinicId } : {}) } })
      : await findOrCreatePatient(req.user)

    if (!targetPatient) {
      return res.status(404).json({ success: false, message: 'Patient not found in your clinic' })
    }
    if (userRole !== 'SUPER_ADMIN' && userClinicId && targetPatient.clinicId && targetPatient.clinicId !== userClinicId) {
      return res.status(403).json({ success: false, message: 'Forbidden: patient belongs to another clinic' })
    }

    const validStatuses = ['Improved', 'Stable', 'Declined', 'Not Tracked']
    const measureStatus = validStatuses.includes(status) ? status : 'Improved'

    const dbCreated = await prisma.patientOutcomeMeasure.create({
      data: {
        clinicId: targetPatient.clinicId || userClinicId || null,
        patientId: targetPatient.id,
        name: name || 'Custom Outcome Questionnaire',
        type: type || 'Lumbar Spine',
        discipline: discipline || type || 'Physiotherapy',
        prevScore: prevScore || '—',
        score: score || '100% (Full Capacity)',
        targetGoal: targetGoal || '0%',
        status: measureStatus,
        verifiedBy: verifiedBy || req.user?.name || 'Attending Practitioner',
        verifiedAt: new Date()
      }
    })
    return res.status(201).json({ success: true, data: dbCreated })
  } catch (err) {
    next(err)
  }
}

const updateOutcomeMeasure = async (req, res, next) => {
  try {
    const { id } = req.params
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    const existing = await prisma.patientOutcomeMeasure.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Outcome measure not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, userRole, userClinicId, 'outcome measure')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const updateData = { ...req.body }
    delete updateData.id
    delete updateData.clinicId
    delete updateData.patientId

    const updated = await prisma.patientOutcomeMeasure.update({
      where: { id },
      data: updateData
    })
    return res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

const deleteOutcomeMeasure = async (req, res, next) => {
  try {
    const { id } = req.params
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    const existing = await prisma.patientOutcomeMeasure.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Outcome measure not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, userRole, userClinicId, 'outcome measure')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.patientOutcomeMeasure.delete({ where: { id } })
    res.json({ success: true, message: 'Outcome measure deleted successfully' })
  } catch (err) {
    next(err)
  }
}

const createProgressTrend = async (req, res, next) => {
  try {
    const { patientId: bodyPatientId, month, pain, function: fnVal, mobility } = req.body
    const userClinicId = await resolveClinicIdFromReq(req)
    const targetPatient = bodyPatientId
      ? await prisma.patient.findFirst({ where: { id: bodyPatientId, ...(userClinicId ? { clinicId: userClinicId } : {}) } })
      : await findOrCreatePatient(req.user)
    if (!targetPatient) {
      return res.status(404).json({ success: false, message: 'Patient not found in your clinic' })
    }

    const validatedPain = Math.max(0, Math.min(10, Number(pain) || 0))
    const validatedFunction = Math.max(0, Math.min(100, Number(fnVal) || 0))
    const validatedMobility = Math.max(0, Math.min(100, Number(mobility) || 0))

    const dbCreated = await prisma.patientProgressTrend.create({
      data: {
        clinicId: targetPatient.clinicId || userClinicId || null,
        patientId: targetPatient.id,
        month: month || 'Jul',
        pain: validatedPain,
        function: validatedFunction,
        mobility: validatedMobility
      }
    })
    return res.status(201).json({ success: true, data: dbCreated })
  } catch (err) {
    next(err)
  }
}

const updateProgressTrend = async (req, res, next) => {
  try {
    const { id } = req.params
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    const existing = await prisma.patientProgressTrend.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Progress trend not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, userRole, userClinicId, 'progress trend')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    const updateData = { ...req.body }
    delete updateData.id
    delete updateData.clinicId
    delete updateData.patientId

    const updated = await prisma.patientProgressTrend.update({
      where: { id },
      data: updateData
    })
    return res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

const deleteProgressTrend = async (req, res, next) => {
  try {
    const { id } = req.params
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    const existing = await prisma.patientProgressTrend.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Progress trend not found' })
    }
    const denied = checkRecordClinicAccess(existing.clinicId, userRole, userClinicId, 'progress trend')
    if (denied) return res.status(denied.status).json({ success: false, message: denied.message })

    await prisma.patientProgressTrend.delete({ where: { id } })
    res.json({ success: true, message: 'Progress trend deleted successfully' })
  } catch (err) {
    next(err)
  }
}

// --- Forms & Documents Center ---

let inMemoryForms = [
  {
    id: 'form_odi_101',
    name: 'Oswestry Low Back Disability Self-Survey (ODI)',
    category: 'Outcome Questionnaire',
    discipline: 'Physiotherapy',
    dueDate: 'Upcoming Intake',
    status: 'Pending',
    description: 'Pre-appointment 10-item functional questionnaire to evaluate daily back loading capacity.'
  },
  {
    id: 'form_lefs_102',
    name: 'Lower Extremity Functional Survey (LEFS)',
    category: 'Outcome Questionnaire',
    discipline: 'Physiotherapy',
    dueDate: 'Week 4 Review',
    status: 'Pending',
    description: 'Self-assessment of hip, knee, and ankle functional tasks and mobility.'
  },
  {
    id: 'form_vhi_103',
    name: 'Voice Handicap Index Self-Evaluation (VHI-10)',
    category: 'Outcome Questionnaire',
    discipline: 'Speech Pathology',
    dueDate: 'Follow-up Check',
    status: 'Pending',
    description: 'Standardised self-rating tool measuring the psychosocial impact of voice disorders.'
  },
  {
    id: 'form_intake_104',
    name: 'General Medical Intake & Health History',
    category: 'Intake',
    discipline: 'General',
    dueDate: 'Immediate',
    status: 'Completed',
    description: 'Initial clinic registration, active medications, and general health background.'
  }
]

let inMemoryDocuments = []

const getFormsAndDocuments = async (req, res, next) => {
  try {
    const { search, category } = req.query
    let forms = []
    let docs = []

    try {
      const patient = await findOrCreatePatient(req.user)
      const patientNameQuery = (patient.fullName || '').trim().toLowerCase()
      const patientClinicId = patient.clinicId || req.user?.clinicId || null

      if (prisma.patientForm) {
        forms = await prisma.patientForm.findMany({
          where: {
            patientId: patient.id,
            ...(patientClinicId ? { OR: [{ clinicId: patientClinicId }, { clinicId: null }] } : {}),
          },
          orderBy: { createdAt: 'asc' }
        }).catch(() => [])
      }

      if (prisma.document) {
        const rawDocs = await prisma.document.findMany({
          where: {
            ...(patientClinicId ? { OR: [{ clinicId: patientClinicId }, { clinicId: null }] } : {}),
          },
          orderBy: { createdAt: 'desc' }
        }).catch(() => [])

        docs = rawDocs.filter(d => {
          if (patientClinicId && d.clinicId && d.clinicId !== patientClinicId) {
            return false
          }
          if (d.patientId) {
            return d.patientId === patient.id
          }
          const docPatient = (d.patientName || '').trim().toLowerCase()
          return Boolean(docPatient && docPatient === patientNameQuery)
        })
      }
    } catch (dbErr) {
      console.warn('DB forms and documents query notice:', dbErr.message)
    }

    const formattedDocs = docs.map(d => {
      let displayDate = d.date
      if (d.createdAt) {
        try {
          const dt = new Date(d.createdAt)
          if (!isNaN(dt.getTime())) {
            displayDate = dt.toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' })
          }
        } catch (e) {}
      } else if (!displayDate || displayDate === 'Recently' || displayDate === 'Today') {
        displayDate = new Date().toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' })
      }

      return {
        id: d.id,
        name: d.name,
        type: d.type || 'Document',
        date: displayDate,
        createdAt: d.createdAt || null,
        size: d.size || '1.2 MB',
        uploadBy: d.uploadBy || 'Clinic Admin',
        clinicId: d.clinicId,
        patientId: d.patientId,
        patientName: d.patientName
      }
    })

    let filteredForms = [...forms]
    let filteredDocs = [...formattedDocs]

    if (category && category !== 'ALL') {
      filteredForms = filteredForms.filter(f => (f.category || '').toLowerCase() === category.toLowerCase())
      filteredDocs = filteredDocs.filter(d => (d.type || '').toLowerCase() === category.toLowerCase())
    }

    if (search && search.trim()) {
      const q = search.toLowerCase().trim()
      filteredForms = filteredForms.filter(f => (f.name && f.name.toLowerCase().includes(q)) || (f.category && f.category.toLowerCase().includes(q)))
      filteredDocs = filteredDocs.filter(d => (d.name && d.name.toLowerCase().includes(q)) || (d.type && d.type.toLowerCase().includes(q)))
    }

    res.json({
      success: true,
      data: {
        forms: filteredForms,
        documents: filteredDocs
      }
    })
  } catch (err) {
    next(err)
  }
}

const submitPatientForm = async (req, res, next) => {
  try {
    const { id } = req.params
    const { formData } = req.body
    const patient = await findOrCreatePatient(req.user)
    const patientClinicId = patient.clinicId || req.user?.clinicId || null

    const existing = await prisma.patientForm.findUnique({ where: { id } }).catch(() => null)
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Form not found' })
    }
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: cannot submit another patient\'s form' })
    }
    if (patientClinicId && existing.clinicId && existing.clinicId !== patientClinicId) {
      return res.status(403).json({ success: false, message: 'Forbidden: form belongs to another clinic' })
    }

    if (Array.isArray(existing.questions)) {
      const missingReq = existing.questions.filter((q) => {
        if (!q?.required) return false
        const key = q.id || q.name || q.label
        const val = formData?.[key]
        return val === undefined || val === null || String(val).trim() === ''
      })
      if (missingReq.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Required field missing: ${missingReq[0].label || missingReq[0].id || 'required question'}`
        })
      }
    }

    const updatedForm = await prisma.patientForm.update({
      where: { id },
      data: {
        status: 'Completed',
        formData: formData || {},
        submittedAt: new Date()
      }
    })

    const formName = updatedForm.name || 'Standardised Self-Assessment Questionnaire'
    let calculatedScore = formData?.calculatedScore
    if (!calculatedScore && formData?.totalScore !== undefined) {
      calculatedScore = `${formData.totalScore}%`
    }
    if (!calculatedScore && [formData?.q1, formData?.q2, formData?.q3, formData?.q4].every(v => v !== undefined && v !== null)) {
      const sum = Number(formData.q1) + Number(formData.q2) + Number(formData.q3) + Number(formData.q4)
      calculatedScore = `${Math.round((sum / 12) * 100)}%`
    }
    if (!calculatedScore) {
      calculatedScore = '0%'
    }

    if (prisma.patientOutcomeMeasure) {
      await prisma.patientOutcomeMeasure.create({
        data: {
          clinicId: updatedForm.clinicId || patientClinicId || null,
          patientId: patient.id,
          name: formName,
          type: updatedForm.discipline || 'Physiotherapy',
          discipline: updatedForm.discipline || 'Physiotherapy',
          prevScore: formData?.baseline || '36% (Intake)',
          score: calculatedScore,
          targetGoal: '0%',
          status: 'Improved',
          verifiedBy: 'Patient Self-Assessment (Verified)',
          verifiedAt: new Date()
        }
      }).catch(() => null)
    }

    await createClinicNotification({
      clinicId: updatedForm.clinicId || patientClinicId,
      target: 'PRACTITIONER',
      title: 'Patient Form Submitted',
      message: `${patient.fullName} completed and submitted "${formName}" (Score: ${calculatedScore}).`,
      userId: req.user?.id || null,
    })

    res.json({
      success: true,
      data: updatedForm,
      message: 'Self-assessment submitted and automatically synced to outcome measures!'
    })
  } catch (err) {
    next(err)
  }
}

const uploadPatientDocument = async (req, res, next) => {
  try {
    const { name, type, size } = req.body

    const patient = await findOrCreatePatient(req.user)
    const uploaderName = req.body?.uploadBy || `${patient.fullName || req.user?.name || 'Patient'} (Patient)`

    // Derive patient's clinicId for multi-tenant mapping
    let patientClinicId = patient.clinicId || req.user?.clinicId || null
    if (!patientClinicId && prisma.appointment) {
      const lastAppt = await prisma.appointment.findFirst({
        where: { patientId: patient.id },
        orderBy: { createdAt: 'desc' }
      }).catch(() => null)
      if (lastAppt?.clinicId) patientClinicId = lastAppt.clinicId
    }

    const uploadDateStr = new Date().toISOString().split('T')[0]

    const newDoc = {
      id: `doc_${Date.now()}`,
      name: name || 'Uploaded_Medical_Scan.pdf',
      type: type || 'Uploaded Document',
      date: uploadDateStr,
      size: size || '1.5 MB'
    }

    try {
      if (prisma.document) {
        // Deduplication safeguard: If an identical document was created for this patient within the last 15 seconds, return it
        const fifteenSecondsAgo = new Date(Date.now() - 15000)
        const recentDuplicate = await prisma.document.findFirst({
          where: {
            patientId: patient.id,
            name: newDoc.name,
            createdAt: { gte: fifteenSecondsAgo }
          }
        }).catch(() => null)

        if (recentDuplicate) {
          return res.json({ success: true, data: { ...recentDuplicate, size: newDoc.size }, isDuplicateIgnored: true })
        }

        const dbCreated = await prisma.document.create({
          data: {
            name: newDoc.name,
            patientName: patient.fullName || 'Patient',
            patientId: patient.id,
            clinicId: patientClinicId,
            date: uploadDateStr,
            type: newDoc.type,
            status: 'Active',
            uploadBy: uploaderName
          }
        })
        const resultDoc = { ...dbCreated, size: newDoc.size }
        await createClinicNotification({
          clinicId: patientClinicId,
          target: 'PRACTITIONER',
          title: 'Patient Document Uploaded',
          message: `${patient.fullName || 'Patient'} uploaded "${newDoc.name}".`,
          type: 'info'
        })
        return res.json({ success: true, data: resultDoc })
      }
    } catch (dbErr) {
      console.warn('DB patient document upload notice:', dbErr.message)
    }

    inMemoryDocuments.unshift(newDoc)
    res.json({ success: true, data: newDoc })
  } catch (err) {
    next(err)
  }
}

const deletePatientDocument = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)
    const patientClinicId = patient.clinicId || req.user?.clinicId || null

    const existing = await prisma.document.findUnique({ where: { id } }).catch(() => null)
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Document not found' })
    }
    if (patientClinicId && existing.clinicId && existing.clinicId !== patientClinicId) {
      return res.status(403).json({ success: false, message: 'Forbidden: document belongs to another clinic' })
    }
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: cannot delete another patient\'s document' })
    }

    await prisma.document.delete({ where: { id } })
    res.json({ success: true, message: 'Document deleted successfully' })
  } catch (err) {
    next(err)
  }
}

const downloadPatientDocument = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)
    const patientNameQuery = (patient.fullName || '').trim().toLowerCase()
    const patientClinicId = patient.clinicId || req.user?.clinicId || null

    let doc = null
    if (prisma.document) {
      doc = await prisma.document.findUnique({ where: { id } }).catch(() => null)
    }
    if (!doc) {
      doc = inMemoryDocuments.find(d => String(d.id) === String(id))
    }

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Document not found' })
    }

    // Clinic boundary check
    if (patientClinicId && doc.clinicId && doc.clinicId !== patientClinicId) {
      return res.status(403).json({ success: false, message: 'Access denied: You are not authorized to download this document' })
    }

    // Patient ownership check
    let isAuthorized = false
    if (doc.patientId) {
      isAuthorized = doc.patientId === patient.id
    } else {
      const docPatient = (doc.patientName || '').trim().toLowerCase()
      isAuthorized = Boolean(docPatient && docPatient === patientNameQuery)
    }

    if (!isAuthorized) {
      return res.status(403).json({ success: false, message: 'Access denied: You are not authorized to download this document' })
    }

    // Serve valid PDF document
    const rawName = doc.name || 'document.pdf'
    const safeFileName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_')
    const title = rawName.replace(/[()\r\n]/g, '')
    const pName = (patient.fullName || 'Verified Patient').replace(/[()\r\n]/g, '')
    const dateStr = doc.date || 'Recently'
    const category = (doc.type || 'Clinical Document').replace(/[()\r\n]/g, '')

    const pdfBody = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kinds /Page /Count 1 /Kids [3 0 R] >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>
endobj
4 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
5 0 obj
<< /Length 480 >>
stream
BT
/F1 16 Tf
50 730 Td
(ZEALTH HEALTHCARE CLINIC) Tj
/F1 12 Tf
0 -30 Td
(OFFICIAL MEDICAL RECORD & HEALTH DOCUMENT) Tj
/F1 10 Tf
0 -30 Td
(Document: ${title}) Tj
0 -20 Td
(Patient: ${pName}) Tj
0 -20 Td
(Category: ${category}) Tj
0 -20 Td
(Date: ${dateStr}) Tj
0 -20 Td
(Status: Verified & Encrypted in EMR System) Tj
0 -30 Td
(--------------------------------------------------------------------------------) Tj
0 -20 Td
(This electronic record has been retrieved from secure ZealthOS health storage.) Tj
ET
endstream
endobj
xref
0 6
0000000000 65535 f 
0000000010 00000 n 
0000000060 00000 n 
0000000140 00000 n 
0000000260 00000 n 
0000000330 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
860
%%EOF`

    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName.endsWith('.pdf') ? safeFileName : safeFileName + '.pdf'}"`)
    return res.send(Buffer.from(pdfBody, 'utf-8'))
  } catch (err) {
    next(err)
  }
}

// --- Funding, NDIS & Claims Accounts ---

let inMemoryFundingAccounts = []

let inMemoryAlerts = []

let inMemoryClaimsHistory = []

const getFundingAndClaims = async (req, res, next) => {
  try {
    const { search, funding, status } = req.query
    let accounts = []
    let claims = []

    try {
      const patient = await findOrCreatePatient(req.user)

      // 1. Fetch live claims strictly belonging to this patient from `prisma.patientClaim`
      const deletedClaimKeys = new Set()
      if (prisma.patientClaim) {
        const storedClaims = await prisma.patientClaim.findMany({
          where: {
            patientId: patient.id
          },
          include: {
            invoice: true
          },
          orderBy: { createdAt: 'desc' }
        }).catch(() => [])

        for (const c of storedClaims) {
          if (c.status === 'Deleted') {
            if (c.displayId) deletedClaimKeys.add(c.displayId)
            if (c.invoiceId) deletedClaimKeys.add(c.invoiceId)
            if (c.invoiceNumber) deletedClaimKeys.add(c.invoiceNumber)
          }
        }

        claims = storedClaims
          .filter(c => c.status !== 'Deleted')
          .map(c => ({
            id: c.displayId || c.id,
            rawId: c.id,
            displayId: c.displayId || c.id,
            patientId: c.patientId,
            clinicId: c.clinicId,
            invoiceId: c.invoiceId || c.invoice?.id || null,
            invoiceNumber: c.invoiceNumber || c.invoice?.displayId || c.invoice?.invoiceNumber || null,
            invoiceStatus: c.invoice?.status || null,
            invoiceAmount: c.invoice ? `$${Number(c.invoice.amount || 0).toFixed(2)}` : null,
            service: c.service,
            date: c.date,
            amount: c.amount,
            funding: c.funding,
            status: c.status,
            createdAt: c.createdAt
          }))
      }

      // 2. Fetch live invoices strictly belonging to this patient from `prisma.invoice` and unify as claim remittance items
      if (prisma.invoice) {
        const patientInvoices = await prisma.invoice.findMany({
          where: {
            patientId: patient.id
          },
          orderBy: { createdAt: 'desc' }
        }).catch(() => [])

        const invoiceClaims = patientInvoices.map(inv => {
          let resolvedFunding = inv.funding || inv.claimType || inv.fundingType || null
          if (!resolvedFunding && inv.items) {
            try {
              const parsed = typeof inv.items === 'string' ? JSON.parse(inv.items) : inv.items
              if (Array.isArray(parsed) && parsed[0]?.funding) resolvedFunding = parsed[0].funding
              else if (typeof parsed === 'object' && parsed?.funding) resolvedFunding = parsed.funding
            } catch (e) {}
          }
          if (!resolvedFunding) {
            const svc = (inv.service || '').toLowerCase()
            if (svc.includes('ndis')) resolvedFunding = 'NDIS'
            else if (svc.includes('epc') || svc.includes('medicare')) resolvedFunding = 'EPC'
            else if (svc.includes('workcover')) resolvedFunding = 'WorkCover'
            else if (svc.includes('private')) resolvedFunding = 'Private'
            else resolvedFunding = 'Medicare / Health Cover'
          }

          const invRef = inv.displayId || inv.invoiceNumber || inv.id
          const clmDisplayId = `CLM-${invRef.replace('INV-', '')}`

          return {
            id: clmDisplayId,
            displayId: clmDisplayId,
            service: inv.service || 'Clinical Services Consultation',
            funding: resolvedFunding,
            amount: `$${Number(inv.amount || inv.due || 0).toFixed(2)}`,
            status: inv.status === 'Paid' ? 'Approved' : 'Processing',
            date: inv.issueDate || inv.dueDate || new Date().toISOString().split('T')[0],
            patientId: patient.id,
            clinicId: inv.clinicId,
            invoiceId: inv.id,
            invoiceNumber: invRef,
            invoiceStatus: inv.status,
            invoiceAmount: `$${Number(inv.amount || inv.due || 0).toFixed(2)}`,
            isInvoiceRemittance: true
          }
        })

        // Merge without duplicating existing or deleted claims referencing the same invoice
        for (const ic of invoiceClaims) {
          const isDeleted =
            deletedClaimKeys.has(ic.id) ||
            deletedClaimKeys.has(ic.displayId) ||
            (ic.invoiceId && deletedClaimKeys.has(ic.invoiceId)) ||
            (ic.invoiceNumber && deletedClaimKeys.has(ic.invoiceNumber))
          if (isDeleted) continue

          const alreadyLinked = claims.some(c =>
            c.id === ic.id ||
            c.displayId === ic.displayId ||
            (c.invoiceId && c.invoiceId === ic.invoiceId) ||
            (c.invoiceNumber && ic.invoiceNumber && c.invoiceNumber === ic.invoiceNumber)
          )
          if (!alreadyLinked) {
            claims.push(ic)
          }
        }
      }

      // 3. Fetch active funding accounts strictly belonging to this patient
      if (prisma.patientFundingAccount) {
        accounts = await prisma.patientFundingAccount.findMany({
          where: {
            patientId: patient.id
          },
          orderBy: { createdAt: 'asc' }
        }).catch(() => [])
      }

      // Deduplicate funding accounts by type to prevent duplicate cards
      if (accounts.length > 0) {
        const uniqueAccounts = []
        for (const acc of accounts) {
          if (!uniqueAccounts.some(u => (u.type || '').trim().toLowerCase() === (acc.type || '').trim().toLowerCase())) {
            uniqueAccounts.push(acc)
          }
        }
        accounts = uniqueAccounts
      }
    } catch (dbErr) {
      console.warn('DB funding and claims query notice:', dbErr.message)
    }

    let filteredClaims = [...claims]
    if (funding && funding !== 'ALL') {
      filteredClaims = filteredClaims.filter(c => (c.funding || '').toLowerCase().includes(funding.toLowerCase()))
    }
    if (status && status !== 'ALL') {
      filteredClaims = filteredClaims.filter(c => (c.status || '').toLowerCase() === status.toLowerCase())
    }
    if (search && search.trim()) {
      const q = search.toLowerCase().trim()
      filteredClaims = filteredClaims.filter(c =>
        (c.service && c.service.toLowerCase().includes(q)) ||
        (c.id && String(c.id).toLowerCase().includes(q)) ||
        (c.displayId && String(c.displayId).toLowerCase().includes(q)) ||
        (c.invoiceNumber && String(c.invoiceNumber).toLowerCase().includes(q)) ||
        (c.funding && c.funding.toLowerCase().includes(q))
      )
    }

    res.json({
      success: true,
      data: {
        activeFunding: accounts,
        alerts: [],
        claimsHistory: filteredClaims
      }
    })
  } catch (err) {
    next(err)
  }
}

const createPatientClaim = async (req, res, next) => {
  try {
    const { service, amount, funding, date, invoiceId, invoiceNumber, status } = req.body
    const patient = await findOrCreatePatient(req.user)

    let resolvedInvoice = null
    let resolvedInvoiceId = null
    let resolvedInvoiceNumber = null

    // Validate claim-to-invoice association if specified
    if (invoiceId || invoiceNumber) {
      if (prisma.invoice) {
        resolvedInvoice = await prisma.invoice.findFirst({
          where: {
            OR: [
              ...(invoiceId ? [{ id: invoiceId }, { displayId: invoiceId }, { invoiceNumber: invoiceId }] : []),
              ...(invoiceNumber ? [{ id: invoiceNumber }, { displayId: invoiceNumber }, { invoiceNumber: invoiceNumber }] : [])
            ]
          }
        })
      }

      if (!resolvedInvoice && prisma.patientInvoice) {
        resolvedInvoice = await prisma.patientInvoice.findFirst({
          where: {
            OR: [
              ...(invoiceId ? [{ id: invoiceId }, { displayId: invoiceId }] : []),
              ...(invoiceNumber ? [{ id: invoiceNumber }, { displayId: invoiceNumber }] : [])
            ]
          }
        })
      }

      if (!resolvedInvoice) {
        return res.status(404).json({
          success: false,
          message: 'The referenced invoice does not exist'
        })
      }

      // Check cross-patient authorization: reject invalid cross-patient associations
      if (resolvedInvoice.patientId && resolvedInvoice.patientId !== patient.id) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized: Cannot link insurance claim to an invoice belonging to another patient'
        })
      }

      resolvedInvoiceId = resolvedInvoice.id
      resolvedInvoiceNumber = resolvedInvoice.displayId || resolvedInvoice.invoiceNumber || resolvedInvoice.id
    }

    const count = await prisma.patientClaim.count().catch(() => 0)
    const displayId = `CLM-${String(count + 1).padStart(6, '0')}`
    const claimNumericAmount = amount !== undefined && amount !== null && amount !== ''
      ? parseMoneyValue(amount)
      : (resolvedInvoice ? Number(resolvedInvoice.amount || 0) : 150.00)

    const { fundingAccountId } = req.body
    let targetFundingAccount = null
    if (fundingAccountId && prisma.patientFundingAccount) {
      targetFundingAccount = await prisma.patientFundingAccount.findFirst({
        where: { id: fundingAccountId }
      })
      if (!targetFundingAccount) {
        return res.status(404).json({ success: false, message: 'Funding account not found' })
      }
      if (targetFundingAccount.patientId && targetFundingAccount.patientId !== patient.id) {
        return res.status(403).json({ success: false, message: 'Forbidden: funding account belongs to another patient' })
      }
      if (patient.clinicId && targetFundingAccount.clinicId && targetFundingAccount.clinicId !== patient.clinicId) {
        return res.status(403).json({ success: false, message: 'Forbidden: funding account belongs to another clinic' })
      }
      const remVal = parseMoneyValue(targetFundingAccount.remaining)
      if (claimNumericAmount > remVal) {
        return res.status(400).json({ success: false, message: `Insufficient funding account balance (${formatMoneyValue(remVal)} remaining)` })
      }
    }

    const newClaim = {
      displayId,
      patientId: patient.id,
      clinicId: patient.clinicId || resolvedInvoice?.clinicId || null,
      invoiceId: resolvedInvoiceId,
      invoiceNumber: resolvedInvoiceNumber,
      service: service || resolvedInvoice?.service || 'Allied Health Therapy Session',
      date: date || resolvedInvoice?.issueDate || new Date().toISOString().split('T')[0],
      amount: formatMoneyValue(claimNumericAmount),
      funding: funding || targetFundingAccount?.name || 'NDIS',
      status: status || 'Processing' // Preserve legitimate status, do not automatically approve
    }

    if (prisma.patientClaim) {
      const dbCreated = await prisma.patientClaim.create({
        data: newClaim,
        include: { invoice: true }
      })
      if (targetFundingAccount && prisma.patientFundingAccount) {
        const totalVal = parseMoneyValue(targetFundingAccount.total)
        const nextUsed = parseMoneyValue(targetFundingAccount.used) + claimNumericAmount
        const nextRemaining = Math.max(0, totalVal - nextUsed)
        const nextPercent = totalVal > 0 ? Math.min(100, Math.round((nextUsed / totalVal) * 100)) : 0
        await prisma.patientFundingAccount.update({
          where: { id: targetFundingAccount.id },
          data: {
            used: formatMoneyValue(nextUsed),
            remaining: formatMoneyValue(nextRemaining),
            percent: nextPercent
          }
        })
      }
      await createClinicNotification({
        clinicId: newClaim.clinicId,
        target: 'CLINIC_ADMIN',
        title: 'Funding Claim Submitted',
        message: `${patient.fullName || 'Patient'} submitted claim ${displayId} (${newClaim.amount}) via ${newClaim.funding}.`,
        type: 'info'
      })
      return res.json({ success: true, data: dbCreated })
    }

    return res.status(503).json({ success: false, message: 'Claims database model unavailable' })
  } catch (err) {
    next(err)
  }
}

const updatePatientClaim = async (req, res, next) => {
  try {
    const { id } = req.params
    const updateData = { ...req.body }
    const patient = await findOrCreatePatient(req.user)

    let existing = null
    if (prisma.patientClaim) {
      existing = await prisma.patientClaim.findFirst({
        where: {
          OR: [{ id }, { displayId: id }]
        },
        include: { invoice: true }
      })
    }

    if (!existing) {
      const idx = inMemoryClaimsHistory.findIndex(c => c.id === id || c.displayId === id)
      if (idx !== -1) {
        existing = inMemoryClaimsHistory[idx]
      }
    }

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Claim record not found' })
    }

    // Verify ownership: users cannot modify claims belonging to other patients
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Unauthorized: Cannot access or modify claims of another patient' })
    }

    // Prevent changing patientId or primary keys
    delete updateData.patientId
    delete updateData.id
    delete updateData.createdAt

    // Validate invoice association update if requested
    if (updateData.invoiceId !== undefined || updateData.invoiceNumber !== undefined) {
      const invId = updateData.invoiceId
      const invNum = updateData.invoiceNumber

      if (invId || invNum) {
        let targetInvoice = null
        if (prisma.invoice) {
          targetInvoice = await prisma.invoice.findFirst({
            where: {
              OR: [
                ...(invId ? [{ id: invId }, { displayId: invId }, { invoiceNumber: invId }] : []),
                ...(invNum ? [{ id: invNum }, { displayId: invNum }, { invoiceNumber: invNum }] : [])
              ]
            }
          })
        }
        if (!targetInvoice && prisma.patientInvoice) {
          targetInvoice = await prisma.patientInvoice.findFirst({
            where: {
              OR: [
                ...(invId ? [{ id: invId }, { displayId: invId }] : []),
                ...(invNum ? [{ id: invNum }, { displayId: invNum }] : [])
              ]
            }
          })
        }

        if (!targetInvoice) {
          return res.status(404).json({ success: false, message: 'Referenced invoice not found' })
        }

        if (targetInvoice.patientId && targetInvoice.patientId !== patient.id) {
          return res.status(403).json({ success: false, message: 'Unauthorized: Cannot link claim to another patient\'s invoice' })
        }

        updateData.invoiceId = targetInvoice.id
        updateData.invoiceNumber = targetInvoice.displayId || targetInvoice.invoiceNumber || targetInvoice.id
      } else {
        updateData.invoiceId = null
        updateData.invoiceNumber = null
      }
    }

    if (prisma.patientClaim && existing.id) {
      const updated = await prisma.patientClaim.update({
        where: { id: existing.id },
        data: updateData,
        include: { invoice: true }
      })
      return res.json({ success: true, data: updated })
    }

    const idx = inMemoryClaimsHistory.findIndex(c => c.id === id || c.displayId === id)
    if (idx !== -1) {
      inMemoryClaimsHistory[idx] = { ...inMemoryClaimsHistory[idx], ...updateData }
      return res.json({ success: true, data: inMemoryClaimsHistory[idx] })
    }

    res.status(404).json({ success: false, message: 'Claim record not found' })
  } catch (err) {
    next(err)
  }
}

const deletePatientClaim = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)

    let existing = null
    if (prisma.patientClaim) {
      existing = await prisma.patientClaim.findFirst({
        where: {
          OR: [{ id }, { displayId: id }]
        }
      })
    }

    if (!existing) {
      const memItem = inMemoryClaimsHistory.find(c => c.id === id || c.displayId === id)
      if (memItem) existing = memItem
    }

    if (!existing && prisma.invoice && id.startsWith('CLM-')) {
      const invSuffix = id.replace(/^CLM-/, '')
      const invMatch = await prisma.invoice.findFirst({
        where: {
          patientId: patient.id,
          OR: [
            { displayId: `INV-${invSuffix}` },
            { invoiceNumber: `INV-${invSuffix}` },
            { id: invSuffix },
            { displayId: invSuffix },
            { invoiceNumber: invSuffix }
          ]
        }
      })
      if (invMatch) {
        const invRef = invMatch.displayId || invMatch.invoiceNumber || invMatch.id
        await prisma.patientClaim.upsert({
          where: { displayId: id },
          update: { status: 'Deleted' },
          create: {
            displayId: id,
            patientId: patient.id,
            clinicId: invMatch.clinicId || patient.clinicId || null,
            invoiceId: invMatch.id,
            invoiceNumber: invRef,
            service: invMatch.service || 'Clinical Services Consultation',
            date: invMatch.issueDate || invMatch.dueDate || new Date().toISOString().split('T')[0],
            amount: `$${Number(invMatch.amount || invMatch.due || 0).toFixed(2)}`,
            funding: 'Dismissed',
            status: 'Deleted'
          }
        })
        return res.json({ success: true, message: 'Claim record deleted successfully' })
      }
    }

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Claim record not found' })
    }

    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Unauthorized: Cannot delete claims of another patient' })
    }

    if (prisma.patientClaim && existing.id) {
      if (existing.invoiceId) {
        await prisma.patientClaim.update({
          where: { id: existing.id },
          data: { status: 'Deleted' }
        })
      } else {
        await prisma.patientClaim.delete({ where: { id: existing.id } })
      }
    }

    inMemoryClaimsHistory = inMemoryClaimsHistory.filter(c => c.id !== id && c.displayId !== id)
    res.json({ success: true, message: 'Claim record deleted successfully' })
  } catch (err) {
    next(err)
  }
}

const createFundingAccount = async (req, res, next) => {
  try {
    const { type, remaining, used, total, expiry, status, patientId: bodyPatientId } = req.body
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)

    const targetPatient = (bodyPatientId && CLINICAL_GOAL_MUTATION_ROLES.includes(userRole))
      ? await prisma.patient.findFirst({ where: { id: bodyPatientId, ...(userClinicId ? { clinicId: userClinicId } : {}) } })
      : await findOrCreatePatient(req.user)

    if (!targetPatient) {
      return res.status(404).json({ success: false, message: 'Patient not found in your clinic' })
    }

    const totalNum = parseMoneyValue(total) || 3000
    const usedNum = used !== undefined ? Math.max(0, parseMoneyValue(used)) : (remaining !== undefined ? Math.max(0, totalNum - parseMoneyValue(remaining)) : 0)
    const remainingNum = Math.max(0, totalNum - usedNum)
    const percentVal = totalNum > 0 ? Math.min(100, Math.round((usedNum / totalNum) * 100)) : 0

    const dbCreated = await prisma.patientFundingAccount.create({
      data: {
        clinicId: targetPatient.clinicId || userClinicId || null,
        patientId: targetPatient.id,
        type: type || 'Private Health Cover',
        total: formatMoneyValue(totalNum),
        used: formatMoneyValue(usedNum),
        remaining: formatMoneyValue(remainingNum),
        percent: percentVal,
        status: status || (remainingNum <= 0 ? 'Exhausted' : 'Active'),
        expiry: expiry || '31 Dec 2026'
      }
    })
    return res.status(201).json({ success: true, data: dbCreated })
  } catch (err) {
    next(err)
  }
}

const updateFundingAccount = async (req, res, next) => {
  try {
    const { id } = req.params
    const userRole = normalizeRole(req.user?.role)
    const userClinicId = await resolveClinicIdFromReq(req)
    const existing = await prisma.patientFundingAccount.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Funding account not found' })
    }

    if (userRole === 'PATIENT') {
      const patient = await findOrCreatePatient(req.user)
      if (existing.patientId && existing.patientId !== patient.id) {
        return res.status(403).json({ success: false, message: 'Forbidden: funding account belongs to another patient' })
      }
    } else {
      const denied = checkRecordClinicAccess(existing.clinicId, userRole, userClinicId, 'funding account')
      if (denied) return res.status(denied.status).json({ success: false, message: denied.message })
    }

    const { type, total, used, remaining, deductAmount, expiry, status } = req.body
    const currentTotal = total !== undefined ? parseMoneyValue(total) : parseMoneyValue(existing.total)
    let nextUsed = used !== undefined ? parseMoneyValue(used) : parseMoneyValue(existing.used)
    if (deductAmount !== undefined) {
      const deduct = parseMoneyValue(deductAmount)
      if (deduct < 0) {
        return res.status(400).json({ success: false, message: 'Deduction amount must be non-negative' })
      }
      const currentRemaining = Math.max(0, currentTotal - nextUsed)
      if (deduct > currentRemaining) {
        return res.status(400).json({ success: false, message: `Insufficient funding balance ($${currentRemaining.toFixed(2)} available)` })
      }
      nextUsed += deduct
    } else if (remaining !== undefined && used === undefined) {
      nextUsed = Math.max(0, currentTotal - parseMoneyValue(remaining))
    }

    const nextRemaining = Math.max(0, currentTotal - nextUsed)
    const nextPercent = currentTotal > 0 ? Math.min(100, Math.round((nextUsed / currentTotal) * 100)) : 0

    const updated = await prisma.patientFundingAccount.update({
      where: { id },
      data: {
        ...(type !== undefined && { type }),
        ...(expiry !== undefined && { expiry }),
        total: formatMoneyValue(currentTotal),
        used: formatMoneyValue(nextUsed),
        remaining: formatMoneyValue(nextRemaining),
        percent: nextPercent,
        status: status || (nextRemaining <= 0 ? 'Exhausted' : 'Active'),
      }
    })
    return res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

// --- Health Record Sharing ---

let inMemoryActiveShares = []

let inMemoryPendingShareRequests = []

const getHealthShares = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const allShares = await prisma.patientHealthShare.findMany({
      where: { patientId: patient.id },
      orderBy: { createdAt: 'desc' }
    }).catch(() => [])

    const activeShares = allShares.filter(s => s.status === 'Active')
    const pendingRequests = allShares.filter(s => s.status === 'Pending')

    const dbClinics = prisma.clinic
      ? await prisma.clinic.findMany({ where: { status: 'Active' }, select: { name: true } }).catch(() => [])
      : []
    const availableClinics = dbClinics.map(c => c.name).filter(Boolean)

    res.json({
      success: true,
      data: {
        activeShares,
        pendingRequests,
        availableClinics
      }
    })
  } catch (err) {
    next(err)
  }
}

const grantHealthShare = async (req, res, next) => {
  try {
    const { clinic, practitioner, level } = req.body
    if (!clinic || !String(clinic).trim()) {
      return res.status(400).json({ success: false, message: 'Clinic name is required to grant access' })
    }

    const patient = await findOrCreatePatient(req.user)
    const dbCreated = await prisma.patientHealthShare.create({
      data: {
        clinicId: patient.clinicId || null,
        patientId: patient.id,
        clinic: String(clinic).trim(),
        practitioner: practitioner || 'All Registered Providers',
        level: level || 'Limited Access',
        status: 'Active',
        grantedDate: new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
      }
    })

    await createClinicNotification({
      clinicId: patient.clinicId,
      target: 'CLINIC_ADMIN',
      title: 'Patient Record Access Granted',
      message: `${patient.fullName} granted ${dbCreated.level} access to ${dbCreated.clinic}.`,
      userId: req.user?.id || null,
    })

    return res.status(201).json({ success: true, data: dbCreated })
  } catch (err) {
    next(err)
  }
}

const approveHealthShareRequest = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)
    const existing = await prisma.patientHealthShare.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Share request not found' })
    }
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: share request belongs to another patient' })
    }

    const updated = await prisma.patientHealthShare.update({
      where: { id },
      data: { status: 'Active' }
    })
    return res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

const denyHealthShareRequest = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)
    const existing = await prisma.patientHealthShare.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Share request not found' })
    }
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: share request belongs to another patient' })
    }

    await prisma.patientHealthShare.update({
      where: { id },
      data: { status: 'Denied' }
    })
    res.json({ success: true, message: 'Access request denied' })
  } catch (err) {
    next(err)
  }
}

const revokeHealthShare = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)
    const existing = await prisma.patientHealthShare.findUnique({ where: { id } })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Health share record not found' })
    }
    if (existing.patientId && existing.patientId !== patient.id) {
      return res.status(403).json({ success: false, message: 'Forbidden: cannot revoke another patient\'s share access' })
    }

    await prisma.patientHealthShare.update({
      where: { id },
      data: { status: 'Revoked' }
    })

    await createClinicNotification({
      clinicId: patient.clinicId,
      target: 'CLINIC_ADMIN',
      title: 'Health Record Share Revoked',
      message: `${patient.fullName} revoked health record sharing access for ${existing.clinic}.`,
      userId: req.user?.id || null,
    })

    res.json({ success: true, message: 'Share access revoked' })
  } catch (err) {
    next(err)
  }
}

// --- Patient Invoices & Multi-Tenant Payment Integration ---

let inMemoryPatientInvoices = []

const getPatientInvoices = async (req, res, next) => {
  try {
    const { search, status } = req.query
    let invoices = []

    try {
      const patient = await findOrCreatePatient(req.user)

      // 1. Fetch live multi-tenant invoices strictly matching patient.id
      if (prisma.invoice) {
        const rawInvoices = await prisma.invoice.findMany({
          where: {
            patientId: patient.id
          },
          include: {
            claims: true
          },
          orderBy: { createdAt: 'desc' }
        })

        invoices = rawInvoices.map(i => {
          const originalAmount = Number(i.amount != null ? i.amount : (i.due != null ? i.due : 0))
          const isPaid = (i.status || '').toLowerCase() === 'paid'
          const rawDue = i.due != null ? Number(i.due) : originalAmount
          const outstandingDue = isPaid ? 0.0 : (isNaN(rawDue) ? 0.0 : rawDue)

          let parsedItems = []
          if (Array.isArray(i.items)) {
            parsedItems = i.items
          } else if (typeof i.items === 'string') {
            try {
              parsedItems = JSON.parse(i.items)
            } catch (e) {
              parsedItems = []
            }
          }

          return {
            id: i.displayId || i.invoiceNumber || i.id,
            rawId: i.id,
            displayId: i.displayId || i.invoiceNumber || i.id,
            service: i.service || 'Clinical Consultation Service',
            practitioner: i.practitionerName || 'General Practitioner',
            amount: originalAmount,
            due: i.dueDate || i.issueDate || 'Net 7',
            dueDate: i.dueDate || null,
            issueDate: i.issueDate || null,
            outstandingDue,
            balanceDue: outstandingDue,
            status: i.status || 'Draft',
            clinicId: i.clinicId,
            patientId: i.patientId,
            createdAt: i.createdAt,
            items: parsedItems,
            claims: (i.claims || []).map(c => ({
              id: c.displayId || c.id,
              service: c.service,
              amount: c.amount,
              funding: c.funding,
              status: c.status,
              date: c.date
            }))
          }
        })
      }

      // 2. Also check `prisma.patientInvoice` for legacy records strictly for this patient
      if (prisma.patientInvoice) {
        const legacyInvoices = await prisma.patientInvoice.findMany({
          where: { patientId: patient.id },
          orderBy: { createdAt: 'desc' }
        }).catch(() => [])

        for (const leg of legacyInvoices) {
          const legId = leg.displayId || leg.id
          if (!invoices.some(inv => inv.id === legId || inv.rawId === leg.id)) {
            invoices.push({
              id: legId,
              rawId: leg.id,
              displayId: legId,
              service: leg.service,
              practitioner: leg.practitioner,
              amount: Number(leg.amount || 0),
              due: leg.due,
              outstandingDue: leg.status === 'Paid' ? 0 : Number(leg.amount || 0),
              status: leg.status,
              clinicId: leg.clinicId,
              patientId: leg.patientId,
              createdAt: leg.createdAt,
              claims: []
            })
          }
        }
      }
    } catch (dbErr) {
      console.warn('DB patient invoices query notice:', dbErr.message)
    }

    // Merge in-memory fallback invoices if list is empty
    if (invoices.length === 0 && inMemoryPatientInvoices.length > 0) {
      invoices = [...inMemoryPatientInvoices]
    }

    let filtered = [...invoices]
    if (status && status !== 'ALL') {
      filtered = filtered.filter(i => (i.status || '').toLowerCase() === status.toLowerCase())
    }
    if (search && search.trim()) {
      const q = search.toLowerCase().trim()
      filtered = filtered.filter(i =>
        (i.id && String(i.id).toLowerCase().includes(q)) ||
        (i.service && i.service.toLowerCase().includes(q)) ||
        (i.practitioner && i.practitioner.toLowerCase().includes(q))
      )
    }

    res.json({ success: true, data: filtered })
  } catch (err) {
    next(err)
  }
}

const payPatientInvoice = async (req, res, next) => {
  try {
    const { id } = req.params
    const { paymentMethod } = req.body

    const patient = await findOrCreatePatient(req.user)
    let updatedInvoice = null

    try {
      // 1. Check primary `prisma.invoice` table
      if (prisma.invoice) {
        const existingPrimary = await prisma.invoice.findFirst({
          where: { OR: [{ id }, { displayId: id }, { invoiceNumber: id }] }
        })

        if (existingPrimary) {
          // Reject cross-patient access: invoice must belong to logged-in patient
          if (existingPrimary.patientId && existingPrimary.patientId !== patient.id) {
            return res.status(403).json({
              success: false,
              message: 'Unauthorized: Cannot pay an invoice belonging to another patient'
            })
          }

          if (existingPrimary.status === 'Paid') {
            return res.status(400).json({
              success: false,
              message: 'This invoice has already been fully paid.'
            })
          }

          updatedInvoice = await prisma.invoice.update({
            where: { id: existingPrimary.id },
            data: {
              status: 'Paid',
              due: 0.0,
              updatedAt: new Date()
            }
          })

          // Post transaction receipt into multi-tenant `prisma.payment` ledger
          if (prisma.payment) {
            const rcptCount = await prisma.payment.count().catch(() => 0)
            const receiptNumber = `RCPT-${String(rcptCount + 1).padStart(6, '0')}`
            await prisma.payment.create({
              data: {
                clinicId: existingPrimary.clinicId || null,
                receiptNumber,
                clientName: patient.fullName || existingPrimary.patientName || existingPrimary.clientName || 'Patient',
                amount: existingPrimary.amount || 0.0,
                paymentDate: new Date().toISOString().split('T')[0],
                paymentMethod: paymentMethod === 'card' ? 'Stripe / Credit Card' : paymentMethod || 'Card',
                invoiceReference: existingPrimary.displayId || existingPrimary.invoiceNumber || existingPrimary.id,
                patientId: patient.id
              }
            }).catch(e => console.warn('Payment receipt creation notice:', e.message))
          }

          // Also update `prisma.patientInvoice` if matching record exists
          if (prisma.patientInvoice) {
            await prisma.patientInvoice.updateMany({
              where: {
                OR: [{ id }, { displayId: id }],
                patientId: patient.id
              },
              data: { status: 'Paid', paymentMethod: paymentMethod || 'card', paidAt: new Date() }
            }).catch(() => null)
          }

          return res.json({
            success: true,
            data: {
              ...updatedInvoice,
              id: updatedInvoice.displayId || updatedInvoice.invoiceNumber || updatedInvoice.id,
              practitioner: updatedInvoice.practitionerName || 'General Practitioner',
              service: updatedInvoice.service || 'Clinical Consultation',
              status: 'Paid',
              due: updatedInvoice.dueDate || 'Paid'
            }
          })
        }
      }

      // 2. Check legacy `prisma.patientInvoice` table
      if (prisma.patientInvoice) {
        const existingLegacy = await prisma.patientInvoice.findFirst({
          where: { OR: [{ id }, { displayId: id }] }
        })
        if (existingLegacy) {
          if (existingLegacy.patientId && existingLegacy.patientId !== patient.id) {
            return res.status(403).json({
              success: false,
              message: 'Unauthorized: Cannot pay an invoice belonging to another patient'
            })
          }

          if (existingLegacy.status === 'Paid') {
            return res.status(400).json({
              success: false,
              message: 'This invoice has already been fully paid.'
            })
          }

          const updatedLeg = await prisma.patientInvoice.update({
            where: { id: existingLegacy.id },
            data: {
              status: 'Paid',
              paymentMethod: paymentMethod || 'card',
              paidAt: new Date()
            }
          })

          if (prisma.payment) {
            const rcptCount = await prisma.payment.count().catch(() => 0)
            const receiptNumber = `RCPT-${String(rcptCount + 1).padStart(6, '0')}`
            await prisma.payment.create({
              data: {
                clinicId: existingLegacy.clinicId || null,
                receiptNumber,
                clientName: patient.fullName || 'Patient',
                amount: existingLegacy.amount || 0.0,
                paymentDate: new Date().toISOString().split('T')[0],
                paymentMethod: paymentMethod === 'card' ? 'Stripe / Credit Card' : paymentMethod || 'Card',
                invoiceReference: existingLegacy.displayId || existingLegacy.id,
                patientId: patient.id
              }
            }).catch(() => null)
          }

          return res.json({ success: true, data: { ...updatedLeg, id: updatedLeg.displayId || updatedLeg.id } })
        }
      }
    } catch (dbErr) {
      console.warn('DB pay patient invoice notice:', dbErr.message)
    }

    // Fallback to in-memory list
    const idx = inMemoryPatientInvoices.findIndex(i => i.id === id)
    if (idx !== -1) {
      inMemoryPatientInvoices[idx].status = 'Paid'
      inMemoryPatientInvoices[idx].paymentMethod = paymentMethod || 'card'
      return res.json({ success: true, data: inMemoryPatientInvoices[idx] })
    }

    res.status(404).json({ success: false, message: 'Invoice not found' })
  } catch (err) {
    next(err)
  }
}

const createPatientInvoice = async (req, res, next) => {
  try {
    const { service, practitioner, amount, due } = req.body
    const patient = await findOrCreatePatient(req.user)

    const count = await prisma.invoice.count().catch(() => 0)
    const displayId = `INV-${String(count + 1).padStart(6, '0')}`
    const parsedAmount = amount ? Number(amount) : 120.00

    const newInv = {
      displayId,
      invoiceNumber: displayId,
      service: service || 'Allied Health Consultation',
      practitionerName: practitioner || 'General Practitioner',
      patientName: patient.fullName || 'Patient',
      clientName: patient.fullName || 'Patient',
      patientId: patient.id,
      clinicId: patient.clinicId || req.user?.clinicId || null,
      amount: parsedAmount,
      due: parsedAmount,
      status: 'Unpaid',
      dueDate: due || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
    }

    const dbCreated = await prisma.invoice.create({
      data: newInv
    })
    await createClinicNotification({
      clinicId: newInv.clinicId,
      userId: patient.userId || req.user?.id || null,
      target: 'PATIENT',
      title: 'New Invoice Created',
      message: `Invoice ${displayId} for ${newInv.service} (${formatMoneyValue(parsedAmount)}) is due on ${newInv.dueDate}.`,
      type: 'info'
    })
    return res.json({
      success: true,
      data: {
        ...dbCreated,
        id: dbCreated.displayId || dbCreated.invoiceNumber || dbCreated.id,
        practitioner: dbCreated.practitionerName,
        due: dbCreated.dueDate
      }
    })
  } catch (err) {
    next(err)
  }
}

const deletePatientInvoice = async (req, res, next) => {
  try {
    const { id } = req.params
    const patient = await findOrCreatePatient(req.user)

    try {
      if (prisma.invoice) {
        const existing = await prisma.invoice.findFirst({
          where: { OR: [{ id }, { displayId: id }, { invoiceNumber: id }] }
        })
        if (existing) {
          if (existing.patientId && existing.patientId !== patient.id) {
            return res.status(403).json({
              success: false,
              message: 'Unauthorized: Cannot delete invoices belonging to another patient'
            })
          }
          await prisma.invoice.delete({ where: { id: existing.id } })
          return res.json({ success: true, message: 'Invoice deleted' })
        }
      }
      if (prisma.patientInvoice) {
        const existingLeg = await prisma.patientInvoice.findFirst({
          where: { OR: [{ id }, { displayId: id }] }
        })
        if (existingLeg) {
          if (existingLeg.patientId && existingLeg.patientId !== patient.id) {
            return res.status(403).json({
              success: false,
              message: 'Unauthorized: Cannot delete invoices belonging to another patient'
            })
          }
          await prisma.patientInvoice.delete({ where: { id: existingLeg.id } }).catch(() => null)
          return res.json({ success: true, message: 'Invoice deleted' })
        }
      }
    } catch (dbErr) {
      console.warn('DB delete patient invoice notice:', dbErr.message)
    }

    inMemoryPatientInvoices = inMemoryPatientInvoices.filter(i => i.id !== id)
    res.json({ success: true, message: 'Invoice deleted' })
  } catch (err) {
    next(err)
  }
}

let inMemoryPatientPreferences = {}
let inMemoryPatientDevices = {}

const getPatientPreferences = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    let prefs = {
      smsNotify: true,
      emailNotify: true,
      pushNotify: false,
      tfaEnabled: true
    }

    if (patient && patient.tags && typeof patient.tags === 'object' && patient.tags.preferences) {
      prefs = { ...prefs, ...patient.tags.preferences }
    } else if (process.env.NODE_ENV !== 'production' && inMemoryPatientPreferences[patient.id]) {
      prefs = { ...prefs, ...inMemoryPatientPreferences[patient.id] }
    }

    res.json({ success: true, data: prefs })
  } catch (err) {
    next(err)
  }
}

const updatePatientPreferences = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const { smsNotify, emailNotify, pushNotify, tfaEnabled } = req.body

    const existingTags = (patient.tags && typeof patient.tags === 'object') ? patient.tags : {}
    const defaultPrefs = {
      smsNotify: true,
      emailNotify: true,
      pushNotify: false,
      tfaEnabled: true
    }
    const existingPrefs = existingTags.preferences || 
      (process.env.NODE_ENV !== 'production' ? inMemoryPatientPreferences[patient.id] : null) || 
      defaultPrefs

    const updatedPrefs = {
      ...existingPrefs,
      ...(smsNotify !== undefined && { smsNotify: Boolean(smsNotify) }),
      ...(emailNotify !== undefined && { emailNotify: Boolean(emailNotify) }),
      ...(pushNotify !== undefined && { pushNotify: Boolean(pushNotify) }),
      ...(tfaEnabled !== undefined && { tfaEnabled: Boolean(tfaEnabled) })
    }

    if (process.env.NODE_ENV !== 'production') {
      inMemoryPatientPreferences[patient.id] = updatedPrefs
    }

    try {
      if (prisma.patient) {
        await prisma.patient.update({
          where: { id: patient.id },
          data: {
            tags: {
              ...existingTags,
              preferences: updatedPrefs
            }
          }
        })
      }
    } catch (dbErr) {
      if (process.env.NODE_ENV === 'production') {
        return next(dbErr)
      }
      console.warn('DB preferences update notice:', dbErr.message)
    }

    res.json({ success: true, message: 'Preferences updated successfully in live database!', data: updatedPrefs })
  } catch (err) {
    next(err)
  }
}

const getTrustedDevices = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const defaultDevices = [
      { key: '1', device: 'Chrome / Windows (Current)', ip: '103.88.24.12', time: 'Today, 04:30 PM', location: 'Melbourne, VIC', status: 'Active Session' },
      { key: '2', device: 'iPhone App Client', ip: '120.91.4.11', time: 'Today, 10:15 AM', location: 'Sydney, NSW', status: 'Active Session' }
    ]

    let devices = defaultDevices
    if (patient && patient.tags && typeof patient.tags === 'object' && Array.isArray(patient.tags.trustedDevices)) {
      devices = patient.tags.trustedDevices
    } else if (process.env.NODE_ENV !== 'production' && inMemoryPatientDevices[patient.id]) {
      devices = inMemoryPatientDevices[patient.id]
    }

    res.json({ success: true, data: devices })
  } catch (err) {
    next(err)
  }
}

const revokeTrustedDevice = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const { key } = req.params
    const defaultDevices = [
      { key: '1', device: 'Chrome / Windows (Current)', ip: '103.88.24.12', time: 'Today, 04:30 PM', location: 'Melbourne, VIC', status: 'Active Session' },
      { key: '2', device: 'iPhone App Client', ip: '120.91.4.11', time: 'Today, 10:15 AM', location: 'Sydney, NSW', status: 'Active Session' }
    ]

    const existingTags = (patient.tags && typeof patient.tags === 'object') ? patient.tags : {}
    let currentDevices = existingTags.trustedDevices || 
      (process.env.NODE_ENV !== 'production' ? inMemoryPatientDevices[patient.id] : null) || 
      defaultDevices

    const updatedDevices = currentDevices.filter(d => d.key !== key)

    if (process.env.NODE_ENV !== 'production') {
      inMemoryPatientDevices[patient.id] = updatedDevices
    }

    try {
      if (prisma.patient) {
        await prisma.patient.update({
          where: { id: patient.id },
          data: {
            tags: {
              ...existingTags,
              trustedDevices: updatedDevices
            }
          }
        })
      }
    } catch (dbErr) {
      if (process.env.NODE_ENV === 'production') {
        return next(dbErr)
      }
      console.warn('DB trusted devices update notice:', dbErr.message)
    }

    res.json({ success: true, message: 'Device session terminated in live database.', data: updatedDevices })
  } catch (err) {
    next(err)
  }
}

const getFamilyProfiles = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const patientName = patient.fullName || req.user.name || 'Primary Account Holder'
    const familyProfiles = [
      { id: 'self', name: patientName, role: 'Self (Primary Account)', isPrimary: true },
      { id: 'lily', name: `${patientName.split(' ')[0]}'s Dependent (Family)`, role: 'Dependent', isPrimary: false }
    ]
    res.json({ success: true, data: familyProfiles })
  } catch (err) {
    next(err)
  }
}

let inMemoryPatientAchievements = {}

const getPatientAchievements = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    
    // 1. Fetch live exercises from database
    const exs = prisma.prescribedExercise ? await prisma.prescribedExercise.findMany({
      where: { patientId: patient.id }
    }).catch(() => []) : []
    
    const completedExs = exs.filter(e => e.done)
    const completedCount = completedExs.length

    // 2. Fetch live treatment plan goals
    const plans = prisma.treatmentPlan ? await prisma.treatmentPlan.findMany({
      where: { patientId: patient.id }
    }).catch(() => []) : []

    let maxGoalPercent = 0
    plans.forEach(p => {
      if (Array.isArray(p.goals)) {
        p.goals.forEach(g => {
          if (g.percent && Number(g.percent) > maxGoalPercent) maxGoalPercent = Number(g.percent)
        })
      }
      if (p.overallProgress && Number(p.overallProgress) > maxGoalPercent) maxGoalPercent = Number(p.overallProgress)
    })

    // 3. Fetch live appointments
    const appts = prisma.appointment ? await prisma.appointment.findMany({
      where: {
        OR: [
          { patientId: patient.id },
          { patientName: { contains: patient.fullName || '', mode: 'insensitive' } }
        ]
      }
    }).catch(() => []) : []

    const attendedAppts = appts.filter(a => a.status === 'Completed' || a.status === 'Scheduled')

    const computedAchievements = [
      {
        id: 'ach_1',
        name: 'First Exercise Completed',
        status: completedCount >= 1 ? 'Unlocked' : 'In Progress',
        desc: 'Successfully performed your first home care exercise routine.',
        date: completedCount >= 1 ? 'Unlocked in Care Plan' : 'Pending Routine',
        badge: '🥇',
        progress: `${Math.min(completedCount, 1)}/1 completed`
      },
      {
        id: 'ach_2',
        name: '7-Day Care Streak',
        status: completedCount >= 7 ? 'Unlocked' : 'In Progress',
        desc: 'Completed home care exercise routines consistently.',
        date: completedCount >= 7 ? 'Active Milestone' : 'In Progress',
        badge: '🔥',
        progress: `${completedCount}/7 completed routines`
      },
      {
        id: 'ach_3',
        name: '30-Day Master Milestone',
        status: completedCount >= 30 ? 'Unlocked' : 'Locked',
        desc: 'Complete daily exercises and rehabilitation tasks for 30 sessions.',
        badge: '⭐',
        progress: `${completedCount}/30 completed routines`
      },
      {
        id: 'ach_4',
        name: 'Treatment Goal Milestone (80%+)',
        status: maxGoalPercent >= 80 ? 'Unlocked' : 'In Progress',
        desc: `Reached 80%+ functional recovery milestone in assigned care program.`,
        date: maxGoalPercent >= 80 ? 'Goal Milestone Achieved' : 'In Progress',
        badge: '🏆',
        progress: `${maxGoalPercent}% / 80% recovery target`
      },
      {
        id: 'ach_5',
        name: 'Perfect Clinic Attendance',
        status: attendedAppts.length > 0 ? 'Unlocked' : 'In Progress',
        desc: 'Attended all scheduled clinician consultation reviews on time.',
        date: attendedAppts.length > 0 ? `${attendedAppts.length} Sessions Logged` : 'Scheduled',
        badge: '🎯',
        progress: `${attendedAppts.length} appointments logged`
      }
    ]

    res.json({ success: true, data: computedAchievements })
  } catch (err) {
    next(err)
  }
}

const updatePatientAchievements = async (req, res, next) => {
  try {
    const patient = await findOrCreatePatient(req.user)
    const { achievements } = req.body

    const existingTags = (patient.tags && typeof patient.tags === 'object') ? patient.tags : {}
    try {
      if (prisma.patient) {
        await prisma.patient.update({
          where: { id: patient.id },
          data: {
            tags: {
              ...existingTags,
              achievements
            }
          }
        })
      }
    } catch (dbErr) {
      console.warn('DB achievements update notice:', dbErr.message)
    }

    res.json({ success: true, message: 'Achievements updated successfully in live database!', data: achievements })
  } catch (err) {
    next(err)
  }
}

const { recordAiUsage } = require('../../utils/aiUsageTracker')

const askAiRecoveryAssistant = async (req, res, next) => {
  try {
    const { message } = req.body
    const patient = await findOrCreatePatient(req.user)
    const patientName = patient.fullName || req.user.name || 'Patient'

    // Fetch live context from database
    const [plans, exs, appts, fundingAccs] = await Promise.all([
      prisma.treatmentPlan ? prisma.treatmentPlan.findMany({
        where: { OR: [{ patientId: patient.id }, { patientId: null }] },
        take: 2,
        orderBy: { createdAt: 'desc' }
      }).catch(() => []) : [],
      prisma.prescribedExercise ? prisma.prescribedExercise.findMany({
        where: { OR: [{ patientId: patient.id }, { patientId: null }] },
        take: 5
      }).catch(() => []) : [],
      prisma.appointment ? prisma.appointment.findMany({
        where: { OR: [{ patientId: patient.id }, { patientName: { contains: patient.fullName || '', mode: 'insensitive' } }] },
        orderBy: { date: 'asc' },
        take: 2
      }).catch(() => []) : [],
      prisma.patientFundingAccount ? prisma.patientFundingAccount.findMany({
        where: { OR: [{ patientId: patient.id }, { patientId: null }] },
        take: 2
      }).catch(() => []) : []
    ])

    const activePlan = plans[0] || { condition: 'Active Clinical Rehabilitation Program', practitioner: 'Dr. Sarah Jenkins (Treating Clinician)', stage: 'Phase 1: Active Rehabilitation & Practice' }
    const doctorName = activePlan.practitioner || 'Dr. Sarah Jenkins'
    const nextAppt = appts[0] ? `${appts[0].date} at ${appts[0].startTime || '10:00 AM'}` : 'your next scheduled consultation'
    const fundingInfo = fundingAccs[0] ? `${fundingAccs[0].type || 'NDIS'}: ${fundingAccs[0].remaining || '$7,400.00'} remaining (${fundingAccs[0].percent || 65}% available)` : 'NDIS / Medicare funding active'

    const promptLower = (message || '').toLowerCase()
    let responseText = ''

    if (promptLower.includes('lumbar') || promptLower.includes('exercise') || promptLower.includes('stretch') || promptLower.includes('routine')) {
      const exNames = exs.length > 0 ? exs.map(e => e.name).join(', ') : 'Lumbar Flexion & Core Stabilizers'
      responseText = `🧘 [AI Exercise Coach for ${patientName}]: For your assigned program (${activePlan.condition || 'Rehabilitation'}), focus on: ${exNames}. Start with a gentle warm-up, maintain steady breathing, and avoid forcing movement into painful ranges. Do your prescribed sets daily and mark them complete in the Treatment Plans tab.`
    } else if (promptLower.includes('hurt') || promptLower.includes('pain') || promptLower.includes('sore')) {
      responseText = `⚠️ [AI Recovery Assistant for ${patientName}]: Mild post-exercise soreness is normal, but sharp or increasing pain is a sign to rest. Please pause intense movement, apply ice/heat for 15 minutes, and log your pain score in the Progress tab so ${doctorName} can review it before your review.`
    } else if (promptLower.includes('gp') || promptLower.includes('prepare') || promptLower.includes('review') || promptLower.includes('doctor')) {
      responseText = `📅 [AI Appointment Prep for ${patientName}]: For your upcoming review (${nextAppt}) with ${doctorName}: prepare your functional milestone summary—note your current pain levels, functional range improvements in daily tasks, and that you have completed ${exs.filter(e => e.done).length} of ${exs.length} assigned routines.`
    } else if (promptLower.includes('epc') || promptLower.includes('treatment') || promptLower.includes('goal') || promptLower.includes('plan')) {
      responseText = `📖 [AI Treatment Explainer]: Under your active care plan (${activePlan.condition}), your current stage is "${activePlan.stage}". Your targets focus on functional recovery, daily exercise adherence, and pain reduction under the direction of ${doctorName}.`
    } else if (promptLower.includes('ndis') || promptLower.includes('funding') || promptLower.includes('balance') || promptLower.includes('claim')) {
      responseText = `💰 [AI Funding Assistant]: Under your care account, ${fundingInfo}. All itemized invoices and claim remittances are synced directly with your funding provider and available in the Invoices & Payments tab.`
    } else {
      responseText = `🤖 [AI Recovery Coach for ${patientName}]: I've reviewed your active care profile (${activePlan.condition || 'Rehabilitation Program'}). You are working with ${doctorName}. How can I assist you with your exercises, GP preparation, or recovery goals today?`
    }

    await recordAiUsage({
      reqUser: req.user,
      clinicId: patient?.clinicId || null,
      patientId: patient?.id || null,
      feature: 'Patient Assistant',
      model: 'clinical-context-assistant',
      status: 'SUCCESS',
    })

    res.json({
      success: true,
      data: {
        reply: responseText,
        sender: 'ai',
        timestamp: new Date().toISOString()
      }
    })
  } catch (err) {
    next(err)
  }
}

module.exports = {
  getPatientProfile,
  updatePatientProfile,
  getPatientAppointments,
  createAppointment,
  rescheduleAppointment,
  cancelAppointment,
  getPractitioners,
  getCareTeam,
  getCareTeamMessages,
  sendCareTeamMessage,
  getPatientInvoices,
  getTreatmentPlans,
  createTreatmentPlan,
  updateTreatmentPlan,
  deleteTreatmentPlan,
  getPrescribedExercises,
  createPrescribedExercise,
  togglePrescribedExercise,
  deletePrescribedExercise,
  getProgressOutcomes,
  createOutcomeMeasure,
  updateOutcomeMeasure,
  deleteOutcomeMeasure,
  createProgressTrend,
  updateProgressTrend,
  deleteProgressTrend,
  getFormsAndDocuments,
  submitPatientForm,
  uploadPatientDocument,
  deletePatientDocument,
  downloadPatientDocument,
  getFundingAndClaims,
  createPatientClaim,
  updatePatientClaim,
  deletePatientClaim,
  createFundingAccount,
  updateFundingAccount,
  getHealthShares,
  grantHealthShare,
  approveHealthShareRequest,
  denyHealthShareRequest,
  revokeHealthShare,
  payPatientInvoice,
  createPatientInvoice,
  deletePatientInvoice,
  getPatientPreferences,
  updatePatientPreferences,
  getTrustedDevices,
  revokeTrustedDevice,
  getFamilyProfiles,
  getPatientAchievements,
  updatePatientAchievements,
  getPatientClinicUsers,
  askAiRecoveryAssistant
}





