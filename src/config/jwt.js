const isProduction = process.env.NODE_ENV === 'production'

const accessSecret = process.env.JWT_ACCESS_SECRET && String(process.env.JWT_ACCESS_SECRET).trim()
const refreshSecret = process.env.JWT_REFRESH_SECRET && String(process.env.JWT_REFRESH_SECRET).trim()

if (isProduction && (!accessSecret || !refreshSecret)) {
  throw new Error('FATAL: JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be configured in production.')
}

module.exports = {
  accessSecret: accessSecret || 'zhealthos_dev_access_key_change_in_prod',
  refreshSecret: refreshSecret || 'zhealthos_dev_refresh_key_change_in_prod',
  accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '7d',
  refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d',
}
