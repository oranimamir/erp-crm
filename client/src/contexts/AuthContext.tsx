import { createContext, useContext, useState, useEffect, useRef, ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../lib/api';

interface User {
  id: number;
  username: string;
  display_name: string;
  role: string;
}

interface AuthContextType {
  user: User | null;
  login: (username: string, password: string) => Promise<{ step: 'done' } | { step: 'otp'; userId: number }>;
  verifyOtp: (userId: number, code: string) => Promise<void>;
  resendOtp: (userId: number) => Promise<void>;
  logout: () => void;
  /** Ends this user's sessions on every browser, this one too */
  logoutEverywhere: () => Promise<void>;
  loading: boolean;
}

const AuthContext = createContext<AuthContextType>(null!);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  // The session is a cookie the page can't see: ask the server who is signed in
  useEffect(() => {
    api.get('/auth/me')
      .then(res => setUser(res.data))
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
  }, []);

  // Proof from /login that the password was right; the code step needs it
  const otpChallenge = useRef('');

  const login = async (username: string, password: string): Promise<{ step: 'done' } | { step: 'otp'; userId: number }> => {
    const res = await api.post('/auth/login', { username, password });
    if (res.data.step === 'otp') {
      otpChallenge.current = res.data.challenge || '';
      return { step: 'otp', userId: res.data.user_id };
    }
    setUser(res.data.user);
    return { step: 'done' };
  };

  const verifyOtp = async (userId: number, code: string): Promise<void> => {
    const res = await api.post('/auth/verify-otp', { user_id: userId, code, challenge: otpChallenge.current });
    otpChallenge.current = '';
    setUser(res.data.user);
  };

  const resendOtp = async (userId: number): Promise<void> => {
    await api.post('/auth/resend-otp', { user_id: userId, challenge: otpChallenge.current });
  };

  const logout = () => {
    // Ends the session on the server too (not just in this browser)
    api.post('/auth/logout').catch(() => { /* the cookie expires anyway */ });
    setUser(null);
    navigate('/login');
  };

  const logoutEverywhere = async () => {
    await api.post('/auth/logout-all');
    setUser(null);
    navigate('/login');
  };

  return (
    <AuthContext.Provider value={{ user, login, verifyOtp, resendOtp, logout, logoutEverywhere, loading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
