-- Non-breaking multi-tenant clinicId indexes across core clinical, scheduling, billing & settings tables
CREATE INDEX `branches_clinicId_idx` ON `branches`(`clinicId`);
CREATE INDEX `practitioners_clinicId_idx` ON `practitioners`(`clinicId`);
CREATE INDEX `patients_clinicId_idx` ON `patients`(`clinicId`);
CREATE INDEX `waitlists_clinicId_idx` ON `waitlists`(`clinicId`);
CREATE INDEX `appointments_clinicId_idx` ON `appointments`(`clinicId`);
CREATE INDEX `invoices_clinicId_idx` ON `invoices`(`clinicId`);
CREATE INDEX `payments_clinicId_idx` ON `payments`(`clinicId`);
CREATE INDEX `products_clinicId_idx` ON `products`(`clinicId`);
CREATE INDEX `service_items_clinicId_idx` ON `service_items`(`clinicId`);
CREATE INDEX `cancellation_reasons_clinicId_idx` ON `cancellation_reasons`(`clinicId`);
CREATE INDEX `client_tags_clinicId_idx` ON `client_tags`(`clinicId`);
CREATE INDEX `contacts_clinicId_idx` ON `contacts`(`clinicId`);
CREATE INDEX `form_templates_clinicId_idx` ON `form_templates`(`clinicId`);
CREATE INDEX `letter_templates_clinicId_idx` ON `letter_templates`(`clinicId`);
CREATE INDEX `note_templates_clinicId_idx` ON `note_templates`(`clinicId`);
CREATE INDEX `api_keys_clinicId_idx` ON `api_keys`(`clinicId`);
