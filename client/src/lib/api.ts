import axios from 'axios';

// The session is an httpOnly cookie the browser sends by itself (page scripts
// can't read it). The X-Requested-With header marks requests as coming from
// this app: the server refuses changes without it, so another site can't make
// the browser send them.
const api = axios.create({ baseURL: '/api', withCredentials: true, headers: { 'X-Requested-With': 'XMLHttpRequest' } });

// Sessions from before the cookie were kept here; never used any more
try { localStorage.removeItem('token'); localStorage.removeItem('user'); } catch { /* storage off */ }

api.interceptors.response.use(
  (res) => res,
  (err) => {
    // A 401 from the login / OTP / invite calls means wrong credentials or code —
    // the page shows that error; only an ended session sends the user to /login
    const url = err.config?.url || '';
    const isAuthCall = /^\/?auth\/(login|verify-otp|resend-otp|accept-invite|invite-info|me|logout)/.test(url);
    if (err.response?.status === 401 && !isAuthCall && window.location.pathname !== '/login') {
      window.location.href = '/login';
    }
    return Promise.reject(err);
  }
);

export default api;
