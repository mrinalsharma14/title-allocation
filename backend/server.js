const express = require('express');
const cors = require('cors');
const path = require('path');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

require('dotenv').config();

const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const titleRoutes = require('./routes/titleRoutes');
const preferenceRoutes = require('./routes/preferenceRoutes');
const allocationRoutes = require('./routes/allocationRoutes');
const reportRoutes = require('./routes/reportRoutes');
const customTitleRoutes = require('./routes/customTitleRoutes');
const supervisorAssignmentRoutes = require('./routes/supervisorAssignmentRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const systemSettingsRoutes = require('./routes/systemSettingsRoutes');
const capacityConflictRoutes = require('./routes/capacityConflictRoutes');
const secondMarkerRoutes = require('./routes/secondMarkerRoutes');
const moduleRoutes = require('./routes/moduleRoutes');
const cohortRoutes = require('./routes/cohortRoutes');


const { connectDB } = require('./config/database');


const app = express();
const PORT = process.env.PORT || 5000;

// Security Middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.tailwindcss.com", "https://code.jquery.com", "https://cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"]
    },
  },
  crossOriginEmbedderPolicy: false
}));

// Disable X-Powered-By header
app.disable('x-powered-by');

// Rate limiting - counted PER CLIENT, never for the whole server.
// The app sits behind a reverse proxy. Without "trust proxy" every request appears to come from the
// proxy's own IP, so ALL users share one counter and get blocked together.
// "1" = trust one proxy hop; raise it if there are more (e.g. Cloudflare + nginx = 2).
app.set('trust proxy', 1);

const jwt = require('jsonwebtoken');
// Works with every express-rate-limit version (ipKeyGenerator only exists in v8+)
const ipOf = (req) => {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  return typeof rateLimit.ipKeyGenerator === 'function' ? rateLimit.ipKeyGenerator(ip) : ip;
};

// Logged-in users are counted by user id (so students sharing the campus Wi-Fi IP don't use up each
// other's allowance); everyone else by IP address.
const keyByUserOrIp = (req) => {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ') && process.env.JWT_SECRET) {
    try {
      const payload = jwt.verify(header.slice(7), process.env.JWT_SECRET, {
        issuer: 'title-allocation-system',
        audience: 'title-allocation-users'
      });
      if (payload.userId) return 'user:' + payload.userId;
    } catch (e) { /* invalid token: fall back to IP */ }
  }
  return 'ip:' + ipOf(req);
};

const tooMany = (message) => ({ message });

// ON LOGIN PAGE - per IP address
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  limit: 200, // generous: a whole campus can share one IP
  keyGenerator: (req) => 'ip:' + ipOf(req),
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany('Too many login attempts, please try again later.')
});
app.use('/api/auth/login', loginLimiter);

// GLOBAL - per logged-in user, or per IP when not logged in
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1500,
  limit: 1500,
  keyGenerator: keyByUserOrIp,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany('Too many requests, please try again shortly.')
});
app.use(limiter);

// CORS Configuration for Production
const corsOptions = {
  origin: process.env.CLIENT_URL || 'https://mdxmru.mdx-eshop.mu',
  credentials: true,
  optionsSuccessStatus: 200
};
app.use(cors(corsOptions));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ---- PATH GUARD: must run BEFORE static and all routes ----
const BLOCKED = new RegExp(
  [
    '^/(?:backend|config|node_modules|to_dump|tests?|scripts?)(?:/|$)',            // sensitive dirs
    '(?:^|/)\\.(?!well-known(?:/|$))',                                              // dotfiles: .env, .git, .htaccess
    '(?:^|/)(?:package(?:-lock)?\\.json|npm-shrinkwrap\\.json|yarn\\.lock|pnpm-lock\\.yaml|server\\.js|ecosystem\\.config\\.js|Dockerfile|docker-compose\\.ya?ml)$',
    '\\.(?:env|map|bak|old|orig|sql|log|ya?ml|pem|key|crt|md|tex|sh)$'              // leftovers/backups
  ].join('|'),
  'i'
);
app.use((req, res, next) => {
  let decoded;
  try {
    decoded = decodeURIComponent(decodeURIComponent(req.path)); // double-decode defeats %252e%252e tricks
  } catch (e) {
    return res.status(400).send('Bad request');
  }
  if (
    decoded.includes('\0') ||
    decoded.includes('\\') ||
    decoded.split('/').includes('..') ||
    BLOCKED.test(req.path) ||
    BLOCKED.test(decoded)
  ) {
    return res.status(404).send('Not found'); // 404, not 403: don't confirm the file exists
  }
  next();
});

app.use(express.static(path.join(__dirname, '../frontend'), {
  dotfiles: 'deny',
  redirect: false,
  extensions: false
}));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/titles', titleRoutes);
app.use('/api/preferences', preferenceRoutes);
app.use('/api/allocations', allocationRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/custom-titles', customTitleRoutes);
app.use('/api/supervisor-assignment', supervisorAssignmentRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/system-settings', systemSettingsRoutes);
app.use('/api/capacity-conflicts', capacityConflictRoutes);
app.use('/api/second-markers', secondMarkerRoutes);
app.use('/api/modules', moduleRoutes);
app.use('/api/cohorts', cohortRoutes);


// Serve frontend
// app.get('*', (req, res) => {
//  res.sendFile(path.join(__dirname, '../frontend/index.html'));
// });


// Serve static files from the frontend folder
// app.use(express.static(path.join(__dirname, '../frontend')));

// If no route matches, serve index.html
// app.get('*', (req, res) => {
//   res.sendFile(path.join(__dirname, '../frontend/index.html'));
// });


//// Block ALL access to backend directory
//app.use('/backend', (req, res) => {
//  res.status(403).send('Access denied');
//});
//
//// Block access to sensitive files/directories
//const blockedPaths = ['/config', '/.env', '/node_modules', '/to_dump', '/.git', '/package.json', '/server.js'];
//blockedPaths.forEach(path => {
//  app.use(path, (req, res) => {
//    res.status(403).send('Access denied');
//  });
//});

// Serve root (replace this with your actual frontend handler)
app.get('/', (req, res) => {
  // For example: res.sendFile(path.join(__dirname, 'frontend', 'index.html'));
  res.send('Root page');
});

// Unknown API routes get JSON 404, not an HTML redirect
app.use('/api', (req, res) => res.status(404).json({ message: 'Route not found' }));

// Redirect everything else to '/'
app.use((req, res, next) => {
  if (req.path === '/') return next();
  return res.redirect(302, '/'); // use 301 for permanent redirects if desired
});

// (Optional) If you want 404 at root for unmatched methods (e.g., POST /),
// you can still add a final 404 handler, but note it may never be reached
// if everything is redirected.
// app.use((req, res) => {
//   res.status(404).send('Not found');
// });



// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    message: process.env.NODE_ENV === 'production'
      ? 'Something went wrong!'
      : err.message
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

// Database connection and server start (only when run directly, so tests can import the app)
if (require.main === module) {
  connectDB().then(() => {
    app.listen(PORT, () => {
      console.log(`Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);
    });
  }).catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

module.exports = app;
