import jwt from "jsonwebtoken";

function getEnv(req) {
  return req?.env || process.env;
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization;

  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Missing or invalid Authorization header",
    });
  }

  const token = header.slice(7);

  try {
    const env = getEnv(req);

    if (!env.JWT_SECRET) {
      throw new Error("JWT_SECRET is not configured");
    }

    const payload = jwt.verify(token, env.JWT_SECRET);
    req.user = payload;
    next();
  } catch {
    return res.status(401).json({
      error: "Invalid or expired token",
    });
  }
}

export function requireAdmin(req, res, next) {
  if (
    !req.user ||
    (req.user.role !== "ADMIN" && req.user.role !== "STAFF")
  ) {
    return res.status(403).json({
      error: "Admin access required",
    });
  }

  next();
}

export function signToken(user, expiresIn, env = process.env) {
  if (!env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not configured");
  }

  return jwt.sign(
    {
      id: user.id,
      phone: user.phone,
      role: user.role,
    },
    env.JWT_SECRET,
    {
      expiresIn: expiresIn || env.JWT_EXPIRES_IN || "30d",
    }
  );
}
