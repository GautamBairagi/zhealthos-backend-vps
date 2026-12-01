const { PrismaClient } = require('@prisma/client')

const prisma = new PrismaClient({
  log: process.env.PRISMA_LOG_QUERIES === 'true' ? ['query', 'info', 'warn', 'error'] : ['warn', 'error'],
})

module.exports = prisma
