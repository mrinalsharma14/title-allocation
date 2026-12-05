const jwt = require('jsonwebtoken');
const User = require('../models/User');

const auth = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({ message: 'No token, authorization denied' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'fallback_secret');
    const user = await User.findById(decoded.userId);

    if (!user) {
      return res.status(401).json({ message: 'Token is not valid' });
    }

    if (user.disabled) {
      return res.status(401).json({ message: 'This account is no longer active' });
    }

    req.user = user;
    next();
  } catch (error) {
    res.status(401).json({ message: 'Token is not valid' });
  }
};

// Routes that list 'admin' are also open to moduleAdmin. What a moduleAdmin may actually see or
// change is limited to their own modules by the cohort scope middleware (see middleware/scope.js).
const authorize = (...roles) => {
  return (req, res, next) => {
    const effectiveRoles = roles.includes('admin')
      ? [...roles, 'moduleAdmin']
      : roles;

    if (!effectiveRoles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' });
    }
    next();
  };
};

// System administrator only (modules, cohorts, assigning module admins, creating admins)
const requireAdmin = () => {
  return (req, res, next) => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin access required' });
    }
    next();
  };
};

// admin or moduleAdmin
const isAdminRole = (user) => !!user && (user.role === 'admin' || user.role === 'moduleAdmin');

module.exports = { auth, authorize, requireAdmin, isAdminRole };
