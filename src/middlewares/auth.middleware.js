const { verifyAccessToken } = require('../utils/token')
const prisma = require('../config/db')

const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1]
      if (token && token !== 'null' && token !== 'undefined') {
        try {
          const decoded = verifyAccessToken(token)
          const user = await prisma.user.findUnique({
            where: { id: decoded.userId },
            select: { id: true, email: true, name: true, role: true, status: true, profileData: true },
          })
          if (user && user.status === 'ACTIVE') {
            if (decoded.sid) {
              const activeSession = await prisma.refreshToken.findUnique({
                where: { id: decoded.sid },
                select: { id: true, expiresAt: true },
              })
              if (!activeSession || activeSession.expiresAt < new Date()) {
                return res.status(401).json({
                  success: false,
                  message: 'Session has been revoked or expired. Please log in again.',
                })
              }
            }
            req.user = user
            req.authSessionId = decoded.sid || null
            return next()
          }
        } catch (err) {
          // Token expired or invalid
        }
      }
    }

    return res.status(401).json({
      success: false,
      message: 'Authentication required. Missing or invalid token.',
    })
  } catch (error) {
    next(error)
  }
}

module.exports = authenticate
