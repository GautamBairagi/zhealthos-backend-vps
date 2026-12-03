const prisma = require('../config/db')
const { emitEvent } = require('../config/socket')

/**
 * Create a tenant-scoped notification in MySQL and broadcast over WebSocket.
 * Never throws so notification delivery failures never abort clinical/billing writes.
 */
const createClinicNotification = async ({
  clinicId = null,
  target = 'CLINIC_ADMIN',
  title,
  message,
  type = 'inbox',
  userId = null,
  isRead = false,
}) => {
  try {
    if (!title || !message || !prisma.notification) return null
    const created = await prisma.notification.create({
      data: {
        clinicId: clinicId || null,
        title: String(title).slice(0, 191),
        message: String(message),
        target: String(target),
        type,
        userId: userId || null,
        isRead: Boolean(isRead),
      },
    })
    emitEvent('notification:new', {
      id: created.id,
      clinicId: created.clinicId,
      title: created.title,
      message: created.message,
      target: created.target,
      type: created.type,
      isRead: false,
      read: false,
      date: 'Just now',
      createdAt: created.createdAt,
    })
    emitEvent('notification:refetch', { target: created.target, clinicId: created.clinicId })
    return created
  } catch (err) {
    console.warn('Notification create notice:', err.message)
    return null
  }
}

module.exports = {
  createClinicNotification,
}
