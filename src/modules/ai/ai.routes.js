const express = require('express')
const router = express.Router()
const aiController = require('./ai.controller')
const authenticate = require('../../middlewares/auth.middleware')
const authorize = require('../../middlewares/role.middleware')

// All AI endpoints require valid JWT authentication
router.use(authenticate)

// POST /api/ai/chat
router.post('/chat', aiController.handleChat)

// POST /api/ai/format-note (Clinicians & Admins)
router.post('/format-note', authorize('SUPER_ADMIN', 'CLINIC_ADMIN', 'PRACTITIONER'), aiController.formatClinicalNote)

// POST /api/ai/generate-report (Clinicians & Admins)
router.post('/generate-report', authorize('SUPER_ADMIN', 'CLINIC_ADMIN', 'PRACTITIONER'), aiController.generateClinicalReport)

// GET /api/ai/usage (Super Admin or Clinic Admin)
router.get('/usage', authorize('SUPER_ADMIN', 'CLINIC_ADMIN'), aiController.getUsageOverview)

module.exports = router
