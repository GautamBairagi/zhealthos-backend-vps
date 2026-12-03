-- Non-breaking additive schema extensions for TreatmentPlan, PrescribedExercise, PatientOutcomeMeasure, PatientForm & Notification
ALTER TABLE `treatment_plans`
  ADD COLUMN `clinicId` VARCHAR(191) NULL,
  ADD COLUMN `practitionerId` VARCHAR(191) NULL;
CREATE INDEX `treatment_plans_clinicId_idx` ON `treatment_plans`(`clinicId`);
CREATE INDEX `treatment_plans_patientId_idx` ON `treatment_plans`(`patientId`);

ALTER TABLE `prescribed_exercises`
  ADD COLUMN `clinicId` VARCHAR(191) NULL,
  ADD COLUMN `practitionerId` VARCHAR(191) NULL,
  ADD COLUMN `sets` INTEGER NULL DEFAULT 3,
  ADD COLUMN `frequency` VARCHAR(191) NULL DEFAULT 'Daily',
  ADD COLUMN `instructions` TEXT NULL,
  ADD COLUMN `compliance` JSON NULL;
CREATE INDEX `prescribed_exercises_clinicId_idx` ON `prescribed_exercises`(`clinicId`);
CREATE INDEX `prescribed_exercises_patientId_idx` ON `prescribed_exercises`(`patientId`);

ALTER TABLE `patient_outcome_measures`
  ADD COLUMN `discipline` VARCHAR(191) NULL,
  ADD COLUMN `targetGoal` VARCHAR(191) NULL DEFAULT '0%',
  ADD COLUMN `isPublishedToPortal` BOOLEAN NOT NULL DEFAULT true;
CREATE INDEX `patient_outcome_measures_clinicId_patientId_idx` ON `patient_outcome_measures`(`clinicId`, `patientId`);

ALTER TABLE `patient_forms`
  ADD COLUMN `discipline` VARCHAR(191) NULL,
  ADD COLUMN `dueDate` VARCHAR(191) NULL,
  ADD COLUMN `questions` JSON NULL,
  ADD COLUMN `assignedBy` VARCHAR(191) NULL;
CREATE INDEX `patient_forms_clinicId_patientId_idx` ON `patient_forms`(`clinicId`, `patientId`);

ALTER TABLE `notifications`
  ADD COLUMN `clinicId` VARCHAR(191) NULL;
CREATE INDEX `notifications_clinicId_target_createdAt_idx` ON `notifications`(`clinicId`, `target`, `createdAt`);
