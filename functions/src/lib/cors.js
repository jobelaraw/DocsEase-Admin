// Websites allowed to call the admin Cloud Functions from a browser (CORS).
// onCall functions default to allowing every origin; this limits them to the admin panel.
// Native apps (the mobile app) don't send an Origin header, so CORS doesn't affect them.
//
// Add the admin panel's domain here when it is served from somewhere new.
const ALLOWED_ORIGINS = [
  "https://gabayan-admin-portal-x7k2.onrender.com",
  "https://gabayan-admin-portal-m4q9.vercel.app",
  "https://docsease-efacc.web.app",
  "https://docsease-efacc.firebaseapp.com",
  /^https:\/\/gabayan-admin-portal-m4q9-[a-z0-9]+-direct-scion\.vercel\.app$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/
];

module.exports = { ALLOWED_ORIGINS };