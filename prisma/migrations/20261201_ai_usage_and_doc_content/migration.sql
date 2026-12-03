-- Safe additive migration for AI Usage Tracking and persisted Report/Document content
ALTER TABLE `documents`
  ADD COLUMN `updatedBy` VARCHAR(191) NULL,
  ADD COLUMN `content` LONGTEXT NULL,
  ADD COLUMN `metadata` JSON NULL;

CREATE TABLE IF NOT EXISTS `ai_usage_logs` (
  `id` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NULL,
  `userName` VARCHAR(191) NULL,
  `userRole` VARCHAR(191) NULL,
  `clinicId` VARCHAR(191) NULL,
  `clinicName` VARCHAR(191) NULL,
  `patientId` VARCHAR(191) NULL,
  `feature` VARCHAR(191) NOT NULL DEFAULT 'AI Chat',
  `model` VARCHAR(191) NOT NULL DEFAULT 'gemini-2.5-flash',
  `promptTokens` INTEGER NOT NULL DEFAULT 0,
  `completionTokens` INTEGER NOT NULL DEFAULT 0,
  `totalTokens` INTEGER NOT NULL DEFAULT 0,
  `estimatedCostUsd` DOUBLE NOT NULL DEFAULT 0,
  `status` VARCHAR(191) NOT NULL DEFAULT 'SUCCESS',
  `errorMessage` TEXT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `ai_usage_logs_clinicId_createdAt_idx`(`clinicId`, `createdAt`),
  INDEX `ai_usage_logs_userId_createdAt_idx`(`userId`, `createdAt`),
  INDEX `ai_usage_logs_status_createdAt_idx`(`status`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
