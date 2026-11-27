import { Router } from "express";
import { z } from "zod";

import { prisma } from "../prismaClient.js";
import { requestOtp, verifyOtp } from "../services/otpService.js";
import { signToken } from "../middleware/auth.js";

const router = Router();


// ============================================================
// CLOUDFLARE / LOCAL OTP RATE LIMITING
// ============================================================

let otpRateLimitBindings = null;

export function configureOtpRateLimiters(bindings) {
  otpRateLimitBindings = bindings || null;
}

const localAttempts = new Map();
const LOCAL_WINDOW_MS = 60 * 1000;

function checkLocalLimit(key, maxAttempts) {
  const now = Date.now();
  const existing = localAttempts.get(key);

  if (
    !existing ||
    now - existing.startedAt >= LOCAL_WINDOW_MS
  ) {
    localAttempts.set(key, {
      startedAt: now,
      count: 1,
    });
    return true;
  }

  if (existing.count >= maxAttempts) {
    return false;
  }

  existing.count++;
  return true;
}

async function applyOtpLimit(
  req,
  res,
  next,
  bindingName,
  bucket,
  maxAttempts,
  message
) {
  try {
    const key = String(
      req.body?.phone || req.ip || "unknown"
    );

    const limiter = otpRateLimitBindings?.[bindingName];

    let allowed;

    if (limiter?.limit) {
      const result = await limiter.limit({ key });
      allowed = result.success;
    } else {
      allowed = checkLocalLimit(
        `${bucket}:${key}`,
        maxAttempts
      );
    }

    if (!allowed) {
      return res.status(429).json({ error: message });
    }

    return next();
  } catch (error) {
    return next(error);
  }
}

const otpRequestLimiter = (req, res, next) =>
  applyOtpLimit(
    req,
    res,
    next,
    "OTP_REQUEST_LIMITER",
    "otp-request",
    5,
    "Too many OTP requests. Please try again later."
  );

const otpVerifyLimiter = (req, res, next) =>
  applyOtpLimit(
    req,
    res,
    next,
    "OTP_VERIFY_LIMITER",
    "otp-verify",
    10,
    "Too many OTP verification attempts. Please try again later."
  );
// ============================================================
// VALIDATION
// ============================================================

const phoneSchema = z.object({
  phone: z
    .string()
    .trim()
    .regex(/^\+?[1-9]\d{9,14}$/, "Invalid phone number"),
});

const verifySchema = phoneSchema.extend({
  code: z
    .string()
    .trim()
    .length(6, "OTP must be 6 digits")
    .regex(/^\d{6}$/, "OTP must contain only numbers"),
});

const registrationSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Name must be at least 2 characters"),

  phone: z
    .string()
    .trim()
    .regex(/^\+?[1-9]\d{9,14}$/, "Invalid phone number"),
});

const registrationVerifySchema = registrationSchema.extend({
  code: z
    .string()
    .trim()
    .length(6, "OTP must be 6 digits")
    .regex(/^\d{6}$/, "OTP must contain only numbers"),
});

// ============================================================
// DEVELOPMENT LOGIN
// ============================================================
// Development-only emergency login.
// This is NOT used by the normal customer login flow.
//
// Existing customer only.
// Never creates a new account.
// Never enabled in production.
// ============================================================

router.post("/dev-login", async (req, res) => {
  if (process.env.NODE_ENV === "production") {
    return res.status(404).json({
      error: "Not found",
    });
  }

  const parsed = phoneSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.errors[0].message,
    });
  }

  const { phone } = parsed.data;

  const user = await prisma.user.findUnique({
    where: { phone },
  });

  // IMPORTANT:
  // Development login cannot create accounts.
  if (!user) {
    return res.status(404).json({
      error:
        "This mobile number is not registered. Please create an account first.",
    });
  }

  // Only customers can use customer login.
  if (user.role !== "CUSTOMER") {
    return res.status(403).json({
      error: "This account cannot use customer login.",
    });
  }

  if (!user.isActive) {
    return res.status(403).json({
      error: "Account disabled. Contact support.",
    });
  }

  const token = signToken(user, undefined, req.env || process.env);

  return res.json({
    token,
    user: {
      id: user.id,
      phone: user.phone,
      name: user.name,
      role: user.role,
    },
  });
});

// ============================================================
// CUSTOMER REGISTRATION - REQUEST OTP
// ============================================================
// PUBLIC ROUTE
// NO JWT REQUIRED.
//
// Flow:
//
// Name + Phone
//      â†“
// Check phone is not already registered
//      â†“
// Send REGISTER OTP
//      â†“
// User enters OTP
// ============================================================

router.post(
  "/register/otp/request",
  otpRequestLimiter,
  async (req, res) => {
    const parsed = registrationSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.errors[0].message,
      });
    }

    const { name, phone } = parsed.data;

    try {
      // Check whether phone already exists.
      const existingUser = await prisma.user.findUnique({
        where: { phone },
      });

      if (existingUser) {
        // Never allow an admin/staff number to be
        // registered as a customer.
        if (existingUser.role !== "CUSTOMER") {
          return res.status(403).json({
            error:
              "This phone number is already registered for an admin account.",
          });
        }

        return res.status(409).json({
          error:
            "This mobile number is already registered. Please log in instead.",
        });
      }

      // Name is validated here.
      //
      // The name is sent again by the frontend when
      // verifying the OTP, because the OTP table only
      // stores the phone/purpose/code information.
      //
      // IMPORTANT:
      // Purpose is REGISTER, NOT LOGIN.
      const { expiresAt } = await requestOtp(phone, "REGISTER");

      console.log(
        `Registration OTP requested for ${phone} (${name})`
      );

      return res.json({
        message: "Registration OTP sent",
        expiresAt,
      });
    } catch (err) {
      console.error(
        "Registration OTP request error:",
        err
      );

      return res.status(500).json({
        error: "Could not send registration OTP.",
      });
    }
  }
);

// ============================================================
// CUSTOMER REGISTRATION - VERIFY OTP
// ============================================================
// PUBLIC ROUTE
// NO JWT REQUIRED.
//
// Flow:
//
// Name + Phone + OTP
//        â†“
// Verify REGISTER OTP
//        â†“
// Create CUSTOMER
//        â†“
// Return success
//        â†“
// NO JWT
//        â†“
// Frontend goes to LOGIN page
// ============================================================

router.post(
  "/register/otp/verify",
  otpVerifyLimiter,
  async (req, res) => {
    const parsed = registrationVerifySchema.safeParse(
      req.body
    );

    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.errors[0].message,
      });
    }

    const { name, phone, code } = parsed.data;

    try {
      // --------------------------------------------------------
      // Check phone again before creating the account.
      // --------------------------------------------------------

      const existingUser = await prisma.user.findUnique({
        where: { phone },
      });

      if (existingUser) {
        if (existingUser.role !== "CUSTOMER") {
          return res.status(403).json({
            error:
              "This phone number is already registered for an admin account.",
          });
        }

        return res.status(409).json({
          error:
            "This mobile number is already registered. Please log in instead.",
        });
      }

      // --------------------------------------------------------
      // Verify REGISTRATION OTP.
      //
      // This is deliberately REGISTER, not LOGIN.
      // --------------------------------------------------------

      const result = await verifyOtp(
        phone,
        code,
        "REGISTER"
      );

      if (!result.valid) {
        return res.status(400).json({
          error: result.reason,
        });
      }

      // --------------------------------------------------------
      // OTP is correct.
      // NOW create the customer.
      // --------------------------------------------------------

      const user = await prisma.user.create({
        data: {
          name,
          phone,
          role: "CUSTOMER",
        },
      });

      if (!user.isActive) {
        return res.status(403).json({
          error: "Account disabled. Contact support.",
        });
      }

      console.log(
        `Customer account created successfully: ${phone}`
      );

      // --------------------------------------------------------
      // VERY IMPORTANT:
      //
      // DO NOT create a JWT here.
      //
      // Registration should NOT automatically log the
      // customer into the application.
      // --------------------------------------------------------

      return res.status(201).json({
        message:
          "Account created successfully. Please log in with your registered mobile number.",

        user: {
          id: user.id,
          phone: user.phone,
          name: user.name,
          role: user.role,
        },
      });
    } catch (err) {
      console.error(
        "Registration OTP verification error:",
        err
      );

      return res.status(500).json({
        error: "Could not complete registration.",
      });
    }
  }
);

// ============================================================
// CUSTOMER LOGIN - REQUEST OTP
// ============================================================
// PUBLIC ROUTE
// NO JWT REQUIRED.
//
// IMPORTANT:
// Only an EXISTING CUSTOMER can request a login OTP.
// Unknown numbers receive an error.
// No account is created here.
// ============================================================

router.post(
  "/otp/request",
  otpRequestLimiter,
  async (req, res) => {
    const parsed = phoneSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.errors[0].message,
      });
    }

    const { phone } = parsed.data;

    try {
      // --------------------------------------------------------
      // Check that the phone belongs to an existing CUSTOMER.
      // --------------------------------------------------------

      const user = await prisma.user.findFirst({
        where: {
          phone,
          role: "CUSTOMER",
        },
      });

      if (!user) {
        return res.status(404).json({
          error:
            "This mobile number is not registered. Please create an account first.",
        });
      }

      if (!user.isActive) {
        return res.status(403).json({
          error: "Account disabled. Contact support.",
        });
      }

      // --------------------------------------------------------
      // Send LOGIN OTP.
      // --------------------------------------------------------

      const { expiresAt } = await requestOtp(
        phone,
        "LOGIN"
      );

      return res.json({
        message: "OTP sent",
        expiresAt,
      });
    } catch (err) {
      console.error(
        "Customer login OTP request error:",
        err
      );

      return res.status(500).json({
        error: "Could not send login OTP.",
      });
    }
  }
);

// ============================================================
// CUSTOMER LOGIN - VERIFY OTP
// ============================================================
// PUBLIC ROUTE
// NO JWT REQUIRED.
//
// Only an existing CUSTOMER can successfully log in.
// ============================================================

router.post(
  "/otp/verify",
  otpVerifyLimiter,
  async (req, res) => {
    const parsed = verifySchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.errors[0].message,
      });
    }

    const { phone, code } = parsed.data;

    try {
      // --------------------------------------------------------
      // Check customer BEFORE verifying/login.
      // --------------------------------------------------------

      const user = await prisma.user.findFirst({
        where: {
          phone,
          role: "CUSTOMER",
        },
      });

      if (!user) {
        return res.status(404).json({
          error:
            "This mobile number is not registered. Please create an account first.",
        });
      }

      if (!user.isActive) {
        return res.status(403).json({
          error: "Account disabled. Contact support.",
        });
      }

      // --------------------------------------------------------
      // Verify LOGIN OTP.
      // --------------------------------------------------------

      const result = await verifyOtp(
        phone,
        code,
        "LOGIN"
      );

      if (!result.valid) {
        return res.status(400).json({
          error: result.reason,
        });
      }

      // --------------------------------------------------------
      // OTP valid.
      // Create JWT and log customer in.
      // --------------------------------------------------------

      const token = signToken(user, undefined, req.env || process.env);

      return res.json({
        token,

        user: {
          id: user.id,
          phone: user.phone,
          name: user.name,
          role: user.role,
        },
      });
    } catch (err) {
      console.error(
        "Customer login OTP verification error:",
        err
      );

      return res.status(500).json({
        error: "Could not verify login OTP.",
      });
    }
  }
);

// ============================================================
// ADMIN LOGIN - REQUEST OTP
// ============================================================
// PUBLIC ROUTE
// NO JWT REQUIRED.
//
// Only existing ADMIN/STAFF accounts can request OTP.
// ============================================================

router.post(
  "/admin/otp/request",
  otpRequestLimiter,
  async (req, res) => {
    const parsed = phoneSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.errors[0].message,
      });
    }

    const { phone } = parsed.data;

    try {
      const admin = await prisma.user.findFirst({
        where: {
          phone,
          role: {
            in: ["ADMIN", "STAFF"],
          },
        },
      });

      if (!admin) {
        return res.status(403).json({
          error: "This number is not registered as an admin.",
        });
      }

      if (!admin.isActive) {
        return res.status(403).json({
          error: "Admin account disabled. Contact support.",
        });
      }

      const { expiresAt } = await requestOtp(
        phone,
        "ADMIN_LOGIN"
      );

      return res.json({
        message: "OTP sent",
        expiresAt,
      });
    } catch (err) {
      console.error(
        "Admin OTP request error:",
        err
      );

      return res.status(500).json({
        error: "Could not send admin OTP.",
      });
    }
  }
);

// ============================================================
// ADMIN LOGIN - VERIFY OTP
// ============================================================
// PUBLIC ROUTE
// NO JWT REQUIRED.
//
// JWT is created ONLY after the ADMIN_LOGIN OTP is verified.
// ============================================================

router.post(
  "/admin/otp/verify",
  otpVerifyLimiter,
  async (req, res) => {
    const parsed = verifySchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.errors[0].message,
      });
    }

    const { phone, code } = parsed.data;

    try {
      // --------------------------------------------------------
      // Verify ADMIN_LOGIN OTP.
      // --------------------------------------------------------

      const result = await verifyOtp(
        phone,
        code,
        "ADMIN_LOGIN"
      );

      if (!result.valid) {
        return res.status(400).json({
          error: result.reason,
        });
      }

      // --------------------------------------------------------
      // Find the actual admin/staff account.
      // --------------------------------------------------------

      const admin = await prisma.user.findFirst({
        where: {
          phone,
          role: {
            in: ["ADMIN", "STAFF"],
          },
        },
      });

      if (!admin) {
        return res.status(403).json({
          error: "Admin account not found.",
        });
      }

      if (!admin.isActive) {
        return res.status(403).json({
          error: "Admin account disabled. Contact support.",
        });
      }

      // --------------------------------------------------------
      // Create admin JWT.
      // --------------------------------------------------------

      const env = req.env || process.env;
      const token = signToken(
        admin,
        env.ADMIN_JWT_EXPIRES_IN || "12h",
        env
      );

      return res.json({
        token,

        user: {
          id: admin.id,
          phone: admin.phone,
          name: admin.name,
          role: admin.role,
        },
      });
    } catch (err) {
      console.error(
        "Admin OTP verification error:",
        err
      );

      return res.status(500).json({
        error: "Could not verify admin OTP.",
      });
    }
  }
);

// ============================================================
// EXPORT
// ============================================================

export default router;

