/** Every Mongoose model, so tools can see the whole schema. A test fails if one is missing. */
import "@modules/media/models/media.model.js";
import "@modules/notifications/models/device-token.model.js";
import "@modules/notifications/models/staff-notification.model.js";
import "@modules/staff-auth/models/staff-login-attempt.model.js";
import "@modules/staff-auth/models/staff-session.model.js";
import "@modules/staff-auth/models/staff-token.model.js";
import "@modules/staff-auth/models/staff-two-factor-challenge.model.js";
import "@modules/staff-auth/models/staff.model.js";
import "@modules/user-auth/models/user-login-attempt.model.js";
import "@modules/user-auth/models/user-role.model.js";
import "@modules/user-auth/models/user-session.model.js";
import "@modules/user-auth/models/user-token.model.js";
import "@modules/user-auth/models/user-verification-code.model.js";
import "@modules/user-auth/models/user.model.js";
import "@shared/audit/audit.model.js";
import "@shared/jobs/job-lease.model.js";
import "@shared/rate-limit/rate-limit.model.js";
