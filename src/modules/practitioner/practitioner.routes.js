const express = require('express')
const router = express.Router()
const controller = require('./practitioner.controller')
const authenticate = require('../../middlewares/auth.middleware')
const authorize = require('../../middlewares/role.middleware')

router.use(authenticate, authorize('SUPER_ADMIN', 'CLINIC_ADMIN', 'PRACTITIONER'))

router.get('/dashboard/stats', controller.getDashboardStats)

router.get('/consultations', controller.getConsultations)
router.post('/consultations', controller.createConsultation)
router.put('/consultations/:id', controller.updateConsultation)
router.delete('/consultations/:id', controller.deleteConsultation)

router.get('/exercises', controller.getPrescribedExercises)
router.post('/exercises', controller.createPrescribedExercise)
router.put('/exercises/:id', controller.updatePrescribedExercise)
router.delete('/exercises/:id', controller.deletePrescribedExercise)
router.put('/exercises/:id/compliance', controller.updatePrescribedExerciseCompliance)

// Treatment Plans & Clinical Goals
const patientController = require('../patient/patient.controller')
router.get('/treatment-plans', patientController.getTreatmentPlans)
router.post('/treatment-plans', patientController.createTreatmentPlan)
router.put('/treatment-plans/:id', patientController.updateTreatmentPlan)
router.delete('/treatment-plans/:id', patientController.deleteTreatmentPlan)

router.get('/appointments', controller.getAppointments)
router.post('/appointments', controller.createAppointment)
router.put('/appointments/:id', controller.updateAppointment)
router.delete('/appointments/:id', controller.deleteAppointment)

router.get('/practitioners', controller.getPractitioners)

router.get('/waitlist', controller.getWaitlist)
router.post('/waitlist', controller.addToWaitlist)
router.patch('/waitlist/:id/status', controller.updateWaitlistStatus)
router.delete('/waitlist/:id', controller.removeFromWaitlist)

router.get('/patients', controller.getPatients)
router.get('/patients/:id', controller.getPatientById)
router.post('/patients', controller.createPatient)
router.put('/patients/:id', controller.updatePatient)
router.delete('/patients/:id', controller.deletePatient)

router.get('/cases', controller.getCases)
router.post('/cases', controller.createCase)
router.put('/cases/:id', controller.updateCase)
router.delete('/cases/:id', controller.deleteCase)

router.get('/outcome-measures/library', controller.getOutcomeMeasuresLibrary)
router.get('/outcome-measures', controller.getOutcomeMeasures)
router.post('/outcome-measures', controller.createOutcomeMeasure)
router.put('/outcome-measures/:id/visibility', controller.updateOutcomeMeasureVisibility)
router.delete('/outcome-measures/:id', controller.deleteOutcomeMeasure)

router.get('/payments', controller.getPayments)
router.post('/payments', controller.createPayment)
router.put('/payments/:id', controller.updatePayment)
router.get('/profile', controller.getProfile)
router.put('/profile', controller.updateProfile)

router.get('/body-chart-templates', controller.getBodyChartTemplates)
router.post('/body-chart-templates', controller.createBodyChartTemplate)
router.put('/body-chart-templates/:id', controller.updateBodyChartTemplate)
router.delete('/body-chart-templates/:id', controller.deleteBodyChartTemplate)

router.get('/settings/integrations', controller.getIntegrations)
router.post('/settings/integrations', controller.createIntegration)
router.put('/settings/integrations/:id', controller.updateIntegration)
router.delete('/settings/integrations/:id', controller.deleteIntegration)

const adminController = require('../clinic-admin/clinic-admin.controller')
router.get('/settings/templates', adminController.getSettingsTemplates)
router.post('/settings/templates', adminController.createSettingsTemplate)
router.put('/settings/templates/:type/:id', adminController.updateSettingsTemplate)
router.delete('/settings/templates/:type/:id', adminController.deleteSettingsTemplate)
router.put('/settings/invoice-templates', adminController.updateInvoiceTemplates)

router.get('/documents', adminController.getDocuments)
router.get('/documents/:id', adminController.getDocumentById)
router.post('/documents', adminController.createDocument)
router.put('/documents/:id', adminController.updateDocument)
router.delete('/documents/:id', adminController.deleteDocument)

router.get('/forms', controller.getAssignedPatientForms)
router.post('/forms/assign', controller.assignPatientForm)

router.get('/invoices', adminController.getInvoices)
router.post('/invoices', adminController.createInvoice)
router.put('/invoices/:id', adminController.updateInvoice)


router.get('/login-history', controller.getLoginHistory)
router.post('/login-history', controller.recordLoginLog)
router.delete('/login-history/:id', controller.revokeLoginSession)

router.post('/change-password', controller.changePassword)
router.get('/security-settings', controller.getSecuritySettings)
router.put('/security-settings', controller.updateSecuritySettings)

router.get('/settings/api-keys', controller.getApiKeys)
router.post('/settings/api-keys', controller.createApiKey)
router.delete('/settings/api-keys/:id', controller.deleteApiKey)

module.exports = router
