import { useState, useEffect } from 'react';
import { Settings, Lock, Monitor, Sun, Moon, Download, DatabaseBackup, Clock, HardDrive, CheckCircle, AlertTriangle, Trash2, User, Mail, Sparkles, LogOut } from 'lucide-react';
import BackupDownloadPicker from '../components/BackupDownloadPicker';
import BackupConnectionCheck from '../components/BackupConnectionCheck';
import { Link, useSearchParams } from 'react-router-dom';
import api from '../lib/api';
import { useToast } from '../contexts/ToastContext';
import { useTheme } from '../contexts/ThemeContext';
import { useAuth } from '../contexts/AuthContext';
import { formatDate } from '../lib/dates';
import DocumentEmailSettings from '../components/DocumentEmailSettings';
import AiSpendingSettings from '../components/AiSpendingSettings';
import OperationNotifySettings from '../components/OperationNotifySettings';

interface SavedBackup { filename: string; size: number; created_at: string; }
interface BackupSchedule { frequency: 'daily' | 'weekly' | 'monthly'; day: number; hour: number; minute: number; }
interface StorageInfo {
  db_path: string;
  db_path_from_env: boolean;
  db_file_exists: boolean;
  db_file_size: number;
  db_file_modified: string | null;
  uploads_path: string;
  uploads_path_from_env: boolean;
  backups_path: string;
  backups_path_from_env: boolean;
  looks_ephemeral: boolean;
  db_engine?: string;
  continuous_backup?: { bucket: string; path: string } | null;
  row_counts: Record<string, number | null>;
  uploads_file_count: number;
  uploads_total_bytes: number;
  /** Where the disk space goes, biggest first */
  disk?: {
    items: Array<{ label: string; bytes: number; files: number; hint?: string }>;
    total_bytes: number;
    root: string | null;
    backups_inside_uploads: boolean;
  };
}

/** Settings sub-tabs; all but Account are admin only. `?tab=` in the URL picks one. */
type SettingsTab = 'account' | 'emails' | 'ai' | 'backup' | 'storage';
const SETTINGS_TABS: { id: SettingsTab; label: string; hint: string; icon: typeof Settings; admin: boolean }[] = [
  { id: 'account', label: 'Account', hint: 'Your password and how the app looks', icon: User, admin: false },
  { id: 'emails', label: 'Emails', hint: 'Default recipients for documents and who hears about operation changes', icon: Mail, admin: true },
  { id: 'ai', label: 'AI reading', hint: 'The monthly spending limit for AI document reading', icon: Sparkles, admin: true },
  { id: 'backup', label: 'Backup', hint: 'Download backups, the automatic schedule and the saved backups', icon: DatabaseBackup, admin: true },
  { id: 'storage', label: 'Storage', hint: 'Where the data is kept and what fills the disk', icon: HardDrive, admin: true },
];

const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export default function SettingsPage() {
  const { addToast } = useToast();
  const { theme, toggleTheme } = useTheme();
  const { user, logoutEverywhere } = useAuth();
  const [params, setParams] = useSearchParams();
  const tabs = SETTINGS_TABS.filter(t => !t.admin || user?.role === 'admin');
  const tab: SettingsTab = tabs.find(t => t.id === params.get('tab'))?.id ?? 'account';
  const [savedBackups, setSavedBackups] = useState<SavedBackup[]>([]);
  const [downloadingFile, setDownloadingFile] = useState<string | null>(null);
  const [deletingFile, setDeletingFile] = useState<string | null>(null);
  const [keepBackups, setKeepBackups] = useState(1);

  // Backup schedule
  const [schedule, setSchedule] = useState<BackupSchedule>({ frequency: 'weekly', day: 0, hour: 2, minute: 0 });
  const [savingSchedule, setSavingSchedule] = useState(false);

  // Storage / persistence diagnostic
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [storageError, setStorageError] = useState(false);

  useEffect(() => {
    if (user?.role === 'admin') {
      api.get('/backup/list').then(r => setSavedBackups(r.data)).catch(() => {});
      api.get('/backup/keep').then(r => setKeepBackups(r.data.keep)).catch(() => {});
      api.get('/backup/schedule').then(r => setSchedule(r.data)).catch(() => {});
      api.get('/health/storage').then(r => setStorage(r.data)).catch(() => setStorageError(true));
    }
  }, [user]);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);


  const handleDeleteSaved = async (b: SavedBackup) => {
    if (!confirm(`Delete the backup of ${formatDate(b.created_at)} (${fmtSize(b.size)}) for good? It frees the disk space and can't be undone.`)) return;
    setDeletingFile(b.filename);
    try {
      const { data } = await api.delete(`/backup/saved/${b.filename}`);
      setSavedBackups(data.backups);
      addToast(`Backup deleted — ${fmtSize(b.size)} freed`, 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete the backup', 'error');
    } finally {
      setDeletingFile(null);
    }
  };

  const handleKeepChange = async (keep: number) => {
    const extra = savedBackups.length - keep;
    if (extra > 0 && !confirm(`Keep only the newest ${keep}? The ${extra} older backup${extra === 1 ? '' : 's'} will be deleted now.`)) return;
    try {
      const { data } = await api.put('/backup/keep', { keep });
      setKeepBackups(data.keep);
      setSavedBackups(data.backups);
      addToast(data.deleted.length ? `Keeping ${keep} — ${data.deleted.length} older backup${data.deleted.length === 1 ? '' : 's'} deleted` : `Keeping the last ${keep} backup${keep === 1 ? '' : 's'}`, 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to save the setting', 'error');
    }
  };

  const handleDownloadSaved = async (filename: string) => {
    setDownloadingFile(filename);
    try {
      const res = await api.get(`/backup/download/${filename}`, { responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      addToast('Failed to download backup file', 'error');
    } finally {
      setDownloadingFile(null);
    }
  };

  const handleSaveSchedule = async () => {
    setSavingSchedule(true);
    try {
      await api.put('/backup/schedule', schedule);
      addToast('Backup schedule updated', 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to update schedule', 'error');
    } finally {
      setSavingSchedule(false);
    }
  };

  const fmtSize = (bytes: number) => {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      addToast('New passwords do not match', 'error');
      return;
    }
    if (newPassword.length < 12) {
      addToast('New password must be at least 12 characters', 'error');
      return;
    }
    setSaving(true);
    try {
      const res = await api.post('/auth/change-password', {
        current_password: currentPassword,
        new_password: newPassword,
      });
      addToast(res.data?.message || 'Password changed successfully', 'success');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to change password', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
          <Settings size={24} className="text-primary-600" />
          Settings
        </h1>
        <p className="text-sm text-gray-500 mt-0.5">{SETTINGS_TABS.find(t => t.id === tab)?.hint}</p>
      </div>

      <div className="flex flex-col md:flex-row gap-6">
        {tabs.length > 1 && (
          <nav className="md:w-52 shrink-0">
            {/* Tabs across the top on a phone, a side menu from tablet width */}
            <div className="flex md:flex-col gap-1 overflow-x-auto md:overflow-visible -mx-4 px-4 md:mx-0 md:px-0 md:sticky md:top-4">
              {tabs.map(t => {
                const Icon = t.icon;
                const on = t.id === tab;
                return (
                  <button key={t.id} type="button" onClick={() => setParams(t.id === 'account' ? {} : { tab: t.id })}
                    className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${on
                      ? 'bg-primary-50 text-primary-700'
                      : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'}`}>
                    <Icon size={16} className={on ? 'text-primary-600' : 'text-gray-400'} />
                    {t.label}
                  </button>
                );
              })}
            </div>
          </nav>
        )}

        <div className="flex-1 min-w-0 max-w-2xl">
          {tab === 'account' && (
            <div className="space-y-6">
      {/* Change Password */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
        <div className="px-6 py-4 border-b border-gray-200">
          <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
            <Lock size={16} className="text-gray-500" />
            Change Password
          </h2>
        </div>
        <form onSubmit={handleChangePassword} className="px-6 py-5 space-y-4">
          <div className="space-y-1">
            <label className="block text-sm font-medium text-gray-700">Current Password</label>
            <input
              type="password"
              value={currentPassword}
              onChange={e => setCurrentPassword(e.target.value)}
              required
              className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
              placeholder="Enter current password"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-sm font-medium text-gray-700">New Password</label>
            <input
              type="password"
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              required
              minLength={12}
              className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
              placeholder="Enter new password"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-sm font-medium text-gray-700">Confirm New Password</label>
            <input
              type="password"
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
              required
              className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
              placeholder="Confirm new password"
            />
          </div>
          <div className="pt-1">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 bg-primary-600 text-white text-sm font-medium rounded-lg hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {saving ? 'Saving...' : 'Update Password'}
            </button>
          </div>
        </form>
      </div>

      {/* Sessions */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
        <div className="px-6 py-4 border-b border-gray-200">
          <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
            <LogOut size={16} className="text-gray-500" />
            Signed-in browsers
          </h2>
        </div>
        <div className="p-6 flex flex-wrap items-center gap-3">
          <p className="text-sm text-gray-600 flex-1 min-w-[16rem]">
            You stay signed in while you work; after 12 hours without use (and at the latest 7 days after signing in) you are asked to sign in again.
            Lost a laptop or signed in on someone else's computer? Sign out everywhere.
          </p>
          <button type="button"
            onClick={() => { if (window.confirm('Sign out on every browser and device, this one included?')) void logoutEverywhere().catch(() => addToast('Could not sign out everywhere', 'error')); }}
            className="px-4 py-2 border border-red-200 text-red-700 text-sm font-medium rounded-lg hover:bg-red-50 transition-colors">
            Sign out everywhere
          </button>
        </div>
      </div>

      {/* Appearance */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
        <div className="px-6 py-4 border-b border-gray-200">
          <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
            <Monitor size={16} className="text-gray-500" />
            Appearance
          </h2>
        </div>
        <div className="px-6 py-5">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-gray-900">Theme</p>
              <p className="text-sm text-gray-500 mt-0.5">Choose between light and dark mode</p>
            </div>
            <button
              onClick={toggleTheme}
              className={`relative inline-flex items-center gap-3 px-4 py-2 rounded-lg border text-sm font-medium transition-colors ${
                theme === 'dark'
                  ? 'bg-gray-800 border-gray-600 text-gray-100 hover:bg-gray-700'
                  : 'bg-gray-100 border-gray-300 text-gray-700 hover:bg-gray-200'
              }`}
            >
              {theme === 'dark' ? (
                <>
                  <Moon size={16} className="text-primary-400" />
                  Dark mode
                </>
              ) : (
                <>
                  <Sun size={16} className="text-amber-500" />
                  Light mode
                </>
              )}
            </button>
          </div>

          {/* Mode cards */}
          <div className="mt-4 grid grid-cols-2 gap-3">
            <button
              onClick={() => theme === 'dark' && toggleTheme()}
              className={`p-4 rounded-lg border-2 text-left transition-all ${
                theme === 'light'
                  ? 'border-primary-500 bg-primary-50'
                  : 'border-gray-200 hover:border-gray-300'
              }`}
            >
              <div className="flex items-center gap-2 mb-2">
                <Sun size={16} className={theme === 'light' ? 'text-primary-600' : 'text-gray-400'} />
                <span className={`text-sm font-medium ${theme === 'light' ? 'text-primary-700' : 'text-gray-700'}`}>Light</span>
                {theme === 'light' && <span className="ml-auto text-xs text-primary-600 font-medium">Active</span>}
              </div>
              <div className="rounded border border-gray-200 bg-white h-12 flex items-center px-2 gap-1">
                <div className="w-2 h-2 rounded-full bg-gray-200" />
                <div className="flex-1 h-1.5 bg-gray-100 rounded" />
              </div>
            </button>
            <button
              onClick={() => theme === 'light' && toggleTheme()}
              className={`p-4 rounded-lg border-2 text-left transition-all ${
                theme === 'dark'
                  ? 'border-primary-500 bg-primary-50'
                  : 'border-gray-200 hover:border-gray-300'
              }`}
            >
              <div className="flex items-center gap-2 mb-2">
                <Moon size={16} className={theme === 'dark' ? 'text-primary-600' : 'text-gray-400'} />
                <span className={`text-sm font-medium ${theme === 'dark' ? 'text-primary-700' : 'text-gray-700'}`}>Dark</span>
                {theme === 'dark' && <span className="ml-auto text-xs text-primary-600 font-medium">Active</span>}
              </div>
              <div className="rounded border border-gray-600 bg-gray-800 h-12 flex items-center px-2 gap-1">
                <div className="w-2 h-2 rounded-full bg-gray-600" />
                <div className="flex-1 h-1.5 bg-gray-700 rounded" />
              </div>
            </button>
          </div>
        </div>
      </div>
            </div>
          )}
          {tab === 'emails' && (
            <div className="space-y-6">
      {/* Default recipients for emailed invoices and packing lists — admin only */}
      {user?.role === 'admin' && <DocumentEmailSettings />}
      {user?.role === 'admin' && <OperationNotifySettings />}

            </div>
          )}
          {tab === 'ai' && (
            <div className="space-y-6">
      <AiSpendingSettings />
            </div>
          )}
          {tab === 'backup' && (
            <div className="space-y-6">
      {/* Backup — admin only */}
      {user?.role === 'admin' && (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
          <div className="px-6 py-4 border-b border-gray-200">
            <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <DatabaseBackup size={16} className="text-gray-500" />
              Backup
            </h2>
          </div>
          <div className="px-6 py-5 space-y-5">
            <BackupDownloadPicker />

            {/* Schedule configuration */}
            <div className="border-t border-gray-100 pt-4">
              <p className="text-sm font-medium text-gray-900 mb-0.5 flex items-center gap-1.5">
                <Clock size={14} className="text-gray-400" />
                Automatic backup schedule
              </p>
              <p className="text-sm text-gray-500 mb-3">{keepBackups === 1 ? 'Only the last backup is' : `The last ${keepBackups} backups are`} kept on the server — change it under Saved backups below.</p>
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Frequency</label>
                  <select
                    value={schedule.frequency}
                    onChange={e => setSchedule(s => ({ ...s, frequency: e.target.value as any, day: e.target.value === 'monthly' ? 1 : 0 }))}
                    className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                  >
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                    <option value="monthly">Monthly</option>
                  </select>
                </div>
                {schedule.frequency === 'weekly' && (
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Day of week</label>
                    <select
                      value={schedule.day}
                      onChange={e => setSchedule(s => ({ ...s, day: Number(e.target.value) }))}
                      className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                    >
                      {DAYS_OF_WEEK.map((d, i) => <option key={i} value={i}>{d}</option>)}
                    </select>
                  </div>
                )}
                {schedule.frequency === 'monthly' && (
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Day of month</label>
                    <input
                      type="number"
                      min={1}
                      max={28}
                      value={schedule.day}
                      onChange={e => setSchedule(s => ({ ...s, day: Math.min(28, Math.max(1, Number(e.target.value))) }))}
                      className="w-20 border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Time (UTC)</label>
                  <div className="flex items-center gap-1">
                    <select
                      value={schedule.hour}
                      onChange={e => setSchedule(s => ({ ...s, hour: Number(e.target.value) }))}
                      className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                    >
                      {Array.from({ length: 24 }, (_, i) => (
                        <option key={i} value={i}>{String(i).padStart(2, '0')}:00</option>
                      ))}
                    </select>
                  </div>
                </div>
                <button
                  onClick={handleSaveSchedule}
                  disabled={savingSchedule}
                  className="px-4 py-1.5 bg-primary-600 text-white text-sm font-medium rounded-lg hover:bg-primary-700 disabled:opacity-50 transition-colors"
                >
                  {savingSchedule ? 'Saving...' : 'Save Schedule'}
                </button>
              </div>
            </div>

            {/* Who gets the backup email, and which tabs, is set per person in User Management */}
            <div className="border-t border-gray-100 pt-4">
              <p className="text-sm font-medium text-gray-900 mb-0.5">Backup by email</p>
              <p className="text-sm text-gray-500">
                Who receives the weekly backup email, and what (everything or chosen tabs), is set per person in{' '}
                <Link to="/admin/users?tab=backups" className="text-primary-600 hover:underline">User Management → Backups</Link>.
              </p>
            </div>

            {/* Saved auto-backups */}
            <div className="border-t border-gray-100 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-0.5">
                <p className="text-sm font-medium text-gray-900">Saved backups</p>
                <label className="flex items-center gap-2 text-xs text-gray-600">
                  Keep the last
                  <select value={keepBackups} onChange={e => handleKeepChange(Number(e.target.value))}
                    className="border border-gray-300 rounded-lg px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-primary-500">
                    {[1, 2, 3, 4, 5, 6, 8, 10].map(n => <option key={n} value={n}>{n}</option>)}
                  </select>
                  backup{keepBackups === 1 ? '' : 's'}
                </label>
              </div>
              <p className="text-sm text-gray-500 mb-3">
                Automatically saved according to your schedule above, on the server's disk
                {savedBackups.length > 0 && <> — {fmtSize(savedBackups.reduce((sum, b) => sum + b.size, 0))} in all</>}.
                Older ones are deleted as new ones are made.
              </p>
              {savedBackups.length === 0 ? (
                <p className="text-xs text-gray-400 italic">No automatic backups saved yet — the first one will run according to your schedule above.</p>
              ) : (
                <div className="divide-y divide-gray-100 rounded-lg border border-gray-200 overflow-hidden">
                  {savedBackups.map(b => (
                    <div key={b.filename} className="flex items-center justify-between px-4 py-2.5 hover:bg-gray-50">
                      <div>
                        <p className="text-sm font-medium text-gray-800">{formatDate(b.created_at)}</p>
                        <p className="text-xs text-gray-400">{fmtSize(b.size)}</p>
                      </div>
                      <div className="flex items-center gap-4">
                        <button
                          onClick={() => handleDownloadSaved(b.filename)}
                          disabled={downloadingFile === b.filename}
                          className="flex items-center gap-1.5 text-xs text-primary-600 hover:text-primary-800 font-medium disabled:opacity-50"
                        >
                          <Download size={13} />
                          {downloadingFile === b.filename ? 'Downloading...' : 'Download'}
                        </button>
                        <button
                          onClick={() => handleDeleteSaved(b)}
                          disabled={deletingFile === b.filename}
                          className="flex items-center gap-1.5 text-xs text-red-600 hover:text-red-800 font-medium disabled:opacity-50"
                          title="Delete this backup for good to free disk space"
                        >
                          <Trash2 size={13} />
                          {deletingFile === b.filename ? 'Deleting...' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

            </div>
          )}
          {tab === 'storage' && (
            <div className="space-y-6">
      {/* Storage & Persistence — admin only */}
      {user?.role === 'admin' && (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
          <div className="px-6 py-4 border-b border-gray-200">
            <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <HardDrive size={16} className="text-gray-500" />
              Storage &amp; Persistence
            </h2>
          </div>
          <div className="px-6 py-5">
            {storageError ? (
              <p className="text-sm text-gray-500">Storage status is unavailable.</p>
            ) : !storage ? (
              <p className="text-sm text-gray-400">Loading storage status…</p>
            ) : (
              <div className="space-y-4">
                {/* Persistence verdict */}
                {storage.looks_ephemeral ? (
                  <div className="flex items-start gap-2 rounded-lg bg-amber-50 border border-amber-200 px-4 py-3">
                    <AlertTriangle size={18} className="text-amber-500 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-semibold text-amber-800">Ephemeral storage — data is at risk</p>
                      <p className="text-xs text-amber-700 mt-0.5">
                        The database is being written inside the app directory, which is wiped on every redeploy.
                        Mount a persistent volume and set <code>DB_PATH</code>, <code>UPLOADS_PATH</code> and <code>BACKUPS_PATH</code> to it.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start gap-2 rounded-lg bg-green-50 border border-green-200 px-4 py-3">
                    <CheckCircle size={18} className="text-green-600 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-semibold text-green-800">Persistent storage — data survives redeploys</p>
                      <p className="text-xs text-green-700 mt-0.5">
                        The database and uploaded files are stored on a persistent volume.
                      </p>
                    </div>
                  </div>
                )}

                {/* Continuous database backup (Litestream) */}
                <div className={`flex items-start gap-2 rounded-lg border px-4 py-3 ${storage.continuous_backup ? 'bg-green-50 border-green-200' : 'bg-gray-50 border-gray-200'}`}>
                  {storage.continuous_backup
                    ? <CheckCircle size={18} className="text-green-600 shrink-0 mt-0.5" />
                    : <AlertTriangle size={18} className="text-gray-400 shrink-0 mt-0.5" />}
                  <div>
                    <p className={`text-sm font-semibold ${storage.continuous_backup ? 'text-green-800' : 'text-gray-700'}`}>
                      Continuous database backup: {storage.continuous_backup ? 'on' : 'off'}
                    </p>
                    <p className={`text-xs mt-0.5 ${storage.continuous_backup ? 'text-green-700' : 'text-gray-500'}`}>
                      {storage.continuous_backup
                        ? <>Every change is copied within seconds to bucket <code>{storage.continuous_backup.bucket}/{storage.continuous_backup.path}</code> (14 days of history); a new volume is restored from it automatically.</>
                        : <>Set the Railway variables <code>LITESTREAM_BUCKET</code>, <code>LITESTREAM_ENDPOINT</code>, <code>LITESTREAM_ACCESS_KEY_ID</code> and <code>LITESTREAM_SECRET_ACCESS_KEY</code> to copy every change to cloud storage. The scheduled backups still run either way.</>}
                      {storage.db_engine && <span className="block text-gray-400 mt-0.5">Database engine: {storage.db_engine}</span>}
                    </p>
                    {storage.continuous_backup && <BackupConnectionCheck />}
                  </div>
                </div>

                {/* Paths */}
                <div className="grid grid-cols-1 gap-2 text-sm">
                  {([
                    ['Database', storage.db_path, storage.db_path_from_env],
                    ['Uploads', storage.uploads_path, storage.uploads_path_from_env],
                    ['Backups', storage.backups_path, storage.backups_path_from_env],
                  ] as [string, string, boolean][]).map(([label, p, fromEnv]) => (
                    <div key={label} className="flex items-center justify-between gap-3">
                      <span className="text-gray-500 shrink-0 w-20">{label}</span>
                      <code className="text-xs text-gray-700 truncate flex-1 text-right">{p}</code>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium shrink-0 ${fromEnv ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}`}>
                        {fromEnv ? 'from env' : 'default'}
                      </span>
                    </div>
                  ))}
                </div>

                {/* DB + uploads stats */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 border-t border-gray-100 pt-4">
                  <div>
                    <p className="text-xs text-gray-500">DB size</p>
                    <p className="text-sm font-semibold text-gray-900">{fmtSize(storage.db_file_size)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-gray-500">DB updated</p>
                    <p className="text-sm font-semibold text-gray-900">{storage.db_file_modified ? formatDate(storage.db_file_modified) : '—'}</p>
                  </div>
                  <div>
                    <p className="text-xs text-gray-500">Uploaded files</p>
                    <p className="text-sm font-semibold text-gray-900">{storage.uploads_file_count.toLocaleString()}</p>
                  </div>
                  <div>
                    <p className="text-xs text-gray-500">Uploads size</p>
                    <p className="text-sm font-semibold text-gray-900">{fmtSize(storage.uploads_total_bytes)}</p>
                  </div>
                </div>

                {/* Disk usage, biggest first */}
                {storage.disk && storage.disk.items.length > 0 && (
                  <div className="border-t border-gray-100 pt-4">
                    <p className="text-xs font-medium text-gray-500 mb-2">
                      Disk usage — {fmtSize(storage.disk.total_bytes)} in all{storage.disk.root ? <> on <code className="text-[11px]">{storage.disk.root}</code></> : ''}
                    </p>
                    {storage.disk.backups_inside_uploads && (
                      <p className="flex items-start gap-1.5 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 mb-2">
                        <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                        The backups folder is inside the uploads folder, so each backup also packs the backups before it. Point BACKUPS_PATH outside UPLOADS_PATH.
                      </p>
                    )}
                    <div className="space-y-1.5">
                      {storage.disk.items.map(item => (
                        <div key={item.label} title={item.hint}>
                          <div className="flex items-center justify-between gap-3 text-xs">
                            <span className="text-gray-700 truncate">{item.label}
                              <span className="text-gray-400"> · {item.files.toLocaleString()} file{item.files === 1 ? '' : 's'}</span>
                            </span>
                            <span className="font-semibold text-gray-900 tabular-nums shrink-0">{fmtSize(item.bytes)}</span>
                          </div>
                          <div className="h-1.5 rounded-full bg-gray-100 mt-0.5">
                            <div className="h-1.5 rounded-full bg-primary-500" style={{ width: `${Math.max(1, Math.round((item.bytes / (storage.disk!.total_bytes || 1)) * 100))}%` }} />
                          </div>
                          {item.hint && <p className="text-[11px] text-gray-400 mt-0.5">{item.hint}</p>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Row counts */}
                <div className="border-t border-gray-100 pt-4">
                  <p className="text-xs font-medium text-gray-500 mb-2">Records</p>
                  <div className="flex flex-wrap gap-2">
                    {(['operations', 'invoices', 'orders', 'customers', 'suppliers', 'wire_transfers'] as const).map(t => (
                      <span key={t} className="text-xs bg-gray-100 text-gray-700 rounded-md px-2 py-1">
                        {t.replace('_', ' ')}: <span className="font-semibold">{storage.row_counts[t] ?? '—'}</span>
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

            </div>
          )}
        </div>
      </div>
    </div>
  );
}
