import {
    LoginThrottleService,
    type ThrottleConfig,
} from "@shared/security/login-throttle.service.js";
import {
    login_attempt_memory_ms,
    login_failures_before_delay,
    login_max_delay_ms,
} from "@modules/user-auth/constants/user-auth.constants.js";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";

const user_throttle: ThrottleConfig = {
    failuresBeforeDelay: login_failures_before_delay,
    maxDelayMs: login_max_delay_ms,
    memoryMs: login_attempt_memory_ms,
};

export const userLoginThrottle = new LoginThrottleService(UserLoginAttemptModel, user_throttle);
