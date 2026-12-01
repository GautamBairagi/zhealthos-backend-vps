const express = require('express')
const router = express.Router()
const aiController = require('./ai.controller')
const authenticate = require('../../middlewares/auth.middleware')

// POST /api/ai/chat (protected with JWT authentication)
router.post('/chat', authenticate, aiController.handleChat)

module.exports = router
