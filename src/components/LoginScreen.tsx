import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldCheck,
  User as UserIcon,
} from 'lucide-react';
import type { UserProfile } from '../types';
import {
  ApiRequestError,
  fetchAuthStatus,
  formatErrorMessage,
  isStandaloneMode,
  loginWithIdPassword,
  setupInitialAdmin,
} from '../lib/apiClient';
import { CATALOG_PHOTO_PRESETS } from '../lib/photoCache';

interface LoginScreenProps {
  onAuthenticated: (user: UserProfile) => void;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ onAuthenticated }) => {
  const [checkingStatus, setCheckingStatus] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [standaloneMode, setStandaloneMode] = useState(false);
  const [connectionWarning, setConnectionWarning] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  const [userId, setUserId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorIsConnection, setErrorIsConnection] = useState(false);

  const checkStatus = useCallback(async () => {
    setCheckingStatus(true);
    setConnectionWarning(null);
    setError(null);
    setErrorIsConnection(false);
    try {
      const res = await fetchAuthStatus();
      setStandaloneMode(isStandaloneMode());
      setSetupRequired(Boolean(res.setupRequired));
      if (res.setupRequired) {
        setInfoNotice(null);
      }
    } catch (err) {
      setSetupRequired(false);
      setConnectionWarning(
        formatErrorMessage(
          err,
          'Tidak dapat terhubung ke server aplikasi. Coba muat ulang halaman.'
        )
      );
    } finally {
      setCheckingStatus(false);
    }
  }, []);

  useEffect(() => {
    void checkStatus();
  }, [checkStatus]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setErrorIsConnection(false);
    setInfoNotice(null);

    if (setupRequired) {
      if (password.length < 6) {
        setError('Password minimal 6 karakter.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Konfirmasi password tidak cocok.');
        return;
      }
      setSubmitting(true);
      try {
        const res = await setupInitialAdmin({
          id: userId.trim(),
          displayName: displayName.trim(),
          password,
        });
        onAuthenticated(res.user);
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 409) {
          setSetupRequired(false);
          setInfoNotice(
            'Akun Admin Pusat sudah terdaftar. Silakan masuk menggunakan ID dan password Anda.'
          );
        } else {
          setError(formatErrorMessage(err, 'Gagal membuat akun Admin Pusat.'));
          setErrorIsConnection(
            err instanceof ApiRequestError ? err.isConnectionOrProxyError : err instanceof TypeError
          );
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    try {
      const res = await loginWithIdPassword({
        id: userId.trim(),
        password,
      });
      onAuthenticated(res.user);
    } catch (err) {
      if (err instanceof ApiRequestError && err.setupRequired) {
        setSetupRequired(true);
        setConnectionWarning(null);
        setInfoNotice(
          'Belum ada akun Admin Pusat terdaftar di server. Lengkapi nama lengkap dan ulangi password di bawah untuk mengaktifkan akun Admin Pusat.'
        );
      } else {
        setError(formatErrorMessage(err, 'ID atau password salah.'));
        setErrorIsConnection(
          err instanceof ApiRequestError ? err.isConnectionOrProxyError : err instanceof TypeError
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="w-full max-w-6xl mx-auto px-6 py-5 flex items-center justify-between gap-8">
        <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
          StokLintas
        </span>
        <span className="text-xs text-slate-500 hidden sm:inline">
          Sistem Inventori &amp; Logistik Multi-Cabang
        </span>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 py-8">
        <div className="w-full max-w-6xl grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          {/* Left Login / First-Run Setup Form */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-8 flex flex-col justify-between">
            <div>
              {checkingStatus ? (
                <div className="py-12 text-sm text-slate-500">Memeriksa status sistem...</div>
              ) : (
                <>
                  <div className="flex items-center gap-2 text-xs font-medium text-blue-700 mb-2">
                    {setupRequired ? (
                      <>
                        <ShieldCheck className="w-4 h-4" />
                        <span>Pengaturan Awal Admin Pusat</span>
                      </>
                    ) : (
                      <>
                        <KeyRound className="w-4 h-4" />
                        <span>Akses Internal Terbatas</span>
                      </>
                    )}
                  </div>

                  <h1
                    className="text-2xl font-bold text-slate-900 tracking-tight leading-tight"
                    style={{ textWrap: 'balance' }}
                  >
                    {setupRequired
                      ? 'Buat Akun Admin Pusat Pertama'
                      : 'Masuk ke Ruang Kerja Inventori'}
                  </h1>
                  <p className="mt-2 text-sm text-slate-600 leading-relaxed">
                    {setupRequired
                      ? 'Tentukan ID dan password Admin Pusat. Setelah dibuat, hanya Admin Pusat yang dapat menambahkan akun staf cabang.'
                      : 'Gunakan ID pengguna dan password yang telah dibuat oleh Admin Pusat.'}
                  </p>

                  <form onSubmit={handleSubmit} className="mt-6 space-y-4">
                    {connectionWarning && !error && (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 space-y-2">
                        <p className="font-medium leading-relaxed">{connectionWarning}</p>
                        <button
                          type="button"
                          onClick={() => void checkStatus()}
                          className="inline-flex items-center gap-1.5 font-semibold text-amber-950 underline underline-offset-2 hover:text-amber-700 cursor-pointer"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Hubungkan Ulang</span>
                        </button>
                      </div>
                    )}

                    {infoNotice && (
                      <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-xs font-medium text-blue-900 leading-relaxed">
                        {infoNotice}
                      </div>
                    )}

                    {error && (
                      <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800 space-y-2">
                        <p className="leading-relaxed">{error}</p>
                        {(errorIsConnection || connectionWarning) && (
                          <button
                            type="button"
                            onClick={() => void checkStatus()}
                            className="inline-flex items-center gap-1.5 font-semibold text-red-900 underline underline-offset-2 hover:text-red-700 cursor-pointer"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Periksa Ulang Koneksi Server</span>
                          </button>
                        )}
                      </div>
                    )}

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        ID Pengguna
                      </label>
                      <div className="relative">
                        <UserIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          required
                          autoComplete="username"
                          value={userId}
                          onChange={(e) => setUserId(e.target.value)}
                          placeholder={setupRequired ? 'Misal: admin' : 'Masukkan ID Anda'}
                          className="w-full pl-10 pr-3.5 py-2.5 text-sm font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                        />
                      </div>
                    </div>

                    {setupRequired && (
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1.5">
                          Nama Lengkap Admin
                        </label>
                        <input
                          type="text"
                          required
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          placeholder="Misal: Admin Pusat"
                          className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                        />
                      </div>
                    )}

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        Password
                      </label>
                      <div className="relative">
                        <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={setupRequired ? 6 : 1}
                          autoComplete={setupRequired ? 'new-password' : 'current-password'}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder={setupRequired ? 'Minimal 6 karakter' : 'Masukkan password'}
                          className="w-full pl-10 pr-10 py-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword((prev) => !prev)}
                          aria-label={showPassword ? 'Sembunyikan password' : 'Tampilkan password'}
                          className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                        >
                          {showPassword ? (
                            <EyeOff className="w-4 h-4" />
                          ) : (
                            <Eye className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </div>

                    {setupRequired && (
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1.5">
                          Ulangi Password
                        </label>
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={6}
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="Ketik ulang password"
                          className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                        />
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-xl disabled:opacity-60 transition-colors cursor-pointer"
                    >
                      <span>
                        {submitting
                          ? 'Memproses...'
                          : setupRequired
                            ? 'Aktifkan Akun Admin Pusat'
                            : 'Masuk'}
                      </span>
                      <ArrowRight className="w-4 h-4" />
                    </button>
                  </form>
                </>
              )}
            </div>

            <div className="mt-8 pt-5 border-t border-slate-100 space-y-2 text-xs text-slate-500">
              <div className="flex items-baseline justify-between">
                <span>Acuan Utama Stok</span>
                <span className="font-mono text-slate-900">KODE STOK (SKU)</span>
              </div>
              <div className="flex items-baseline justify-between">
                <span>Pembuatan Akun</span>
                <span className="font-mono text-slate-900">Khusus Admin Pusat</span>
              </div>
              <div className="flex items-baseline justify-between">
                <span>Penyimpanan &amp; Offline</span>
                <span className="font-mono text-slate-900">
                  {standaloneMode ? 'Lokal Browser (Mandiri)' : 'Server + Cache Offline'}
                </span>
              </div>
            </div>
          </div>

          {/* Right Product Showcase */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-6 flex flex-col justify-between">
            <div className="flex items-baseline justify-between gap-4 pb-4 border-b border-slate-100">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Daftar Inventory, Costing Report &amp; Foto Produk
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Pantau Awal, Barang Masuk, Retur, Costing, Saldo Akhir, Fisik, dan Selisih per
                  Kode Stok.
                </p>
              </div>
              <span className="font-mono text-xs text-slate-500 whitespace-nowrap">
                LOC-01 · LOC-02
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3.5 my-5">
              {CATALOG_PHOTO_PRESETS.map((preset) => (
                <div
                  key={preset.id}
                  className="border border-slate-200 rounded-xl overflow-hidden bg-slate-50"
                >
                  <img
                    src={preset.url}
                    alt={preset.label}
                    referrerPolicy="no-referrer"
                    className="w-full aspect-[4/3] object-cover"
                  />
                  <div className="px-2.5 py-2 text-xs font-medium text-slate-800 truncate bg-white border-t border-slate-100">
                    {preset.label}
                  </div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-3 gap-4 pt-4 border-t border-slate-100 text-xs">
              <div>
                <div className="font-semibold text-slate-900">Berbasis Kode Stok</div>
                <div className="text-slate-500 mt-0.5">
                  Semua mutasi, opname, &amp; import terikat Kode Stok
                </div>
              </div>
              <div>
                <div className="font-semibold text-slate-900">Transfer Langsung</div>
                <div className="text-slate-500 mt-0.5">
                  Langsung terkirim &amp; tercatat di lokasi tujuan
                </div>
              </div>
              <div>
                <div className="font-semibold text-slate-900">Format Excel Opname</div>
                <div className="text-slate-500 mt-0.5">
                  Import &amp; eksport langsung sesuai template
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
