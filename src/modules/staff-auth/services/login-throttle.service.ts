import {
    LoginThrottleService,
    loginDelayMs as delayFor,
    type ThrottleConfig,
} from "@shared/security/login-throttle.service.js";
import {
    login_attempt_memory_ms,
    login_failures_before_delay,
    login_max_delay_ms,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";

export { LoginThrottleService };

const staff_throttle: ThrottleConfig = {
    failuresBeforeDelay: login_failures_before_delay,
    maxDelayMs: login_max_delay_ms,
    memoryMs: login_attempt_memory_ms,
};

export const loginDelayMs = (failures: number): number => delayFor(failures, staff_throttle);

export const loginThrottle = new LoginThrottleService(StaffLoginAttemptModel, staff_throttle);
