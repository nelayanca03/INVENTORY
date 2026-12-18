import React, { useState } from 'react';
import { ArrowRight, LogOut, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { UserProfile } from '../types';
import { signInWithGoogle, signOutFirebase } from '../lib/firebaseBackend';
import { formatErrorMessage } from '../lib/apiClient';

interface LoginScreenProps {
  loadingAuth?: boolean;
  deactivatedProfile?: UserProfile | null;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({
  loadingAuth = false,
  deactivatedProfile = null,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleGoogleSignIn = async () => {
    setError(null);
    setSubmitting(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';
      if (raw.includes('popup-closed-by-user')) {
        setError('Jendela login Google ditutup sebelum selesai. Silakan coba lagi.');
      } else if (raw.includes('popup-blocked')) {
        setError('Popup login diblokir browser. Izinkan popup untuk situs ini lalu coba kembali.');
      } else if (raw.includes('unauthorized-domain')) {
        const host = typeof window !== 'undefined' ? window.location.hostname : '';
        setError(
          `Domain "${host}" belum terdaftar di Authorized domains Firebase Authentication. Tambahkan domain ini di Firebase Console → Authentication → Settings → Authorized domains, lalu muat ulang halaman.`
        );
      } else {
        setError(formatErrorMessage(err, 'Gagal masuk dengan akun Google. Silakan coba lagi.'));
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
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-8 flex flex-col justify-between shadow-xs">
          {loadingAuth ? (
            <div className="py-12 text-center space-y-3">
              <div className="w-7 h-7 border-2 border-slate-200 border-t-slate-900 rounded-full animate-spin mx-auto" />
              <div className="text-sm text-slate-600">Menghubungkan ke server Firebase...</div>
            </div>
          ) : deactivatedProfile ? (
            <div className="space-y-5">
              <div className="flex items-center gap-2 text-xs font-medium text-red-700">
                <ShieldAlert className="w-4 h-4" />
                <span>Akses Akun Dinonaktifkan</span>
              </div>
              <div>
                <h1 className="text-xl font-bold text-slate-900 tracking-tight">
                  Akun Anda Belum Aktif
                </h1>
                <p className="mt-2 text-sm text-slate-600 leading-relaxed">
                  Akun <strong className="text-slate-900">{deactivatedProfile.displayName}</strong>{' '}
                  ({deactivatedProfile.email || deactivatedProfile.id}) saat ini dinonaktifkan oleh
                  Admin Pusat. Hubungi Admin Pusat untuk mengaktifkan kembali akses Anda.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void signOutFirebase()}
                className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition-colors cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                <span>Keluar &amp; Ganti Akun Google</span>
              </button>
            </div>
          ) : (
            <div>
              <div className="flex items-center gap-2 text-xs font-medium text-blue-700 mb-2">
                <ShieldCheck className="w-4 h-4" />
                <span>Sinkronisasi Cloud Real-Time (Firebase)</span>
              </div>

              <h1
                className="text-2xl font-bold text-slate-900 tracking-tight leading-tight"
                style={{ textWrap: 'balance' }}
              >
                Masuk ke Ruang Kerja Inventori
              </h1>
              <p className="mt-2 text-sm text-slate-600 leading-relaxed">
                Masuk menggunakan akun Google Anda untuk mengakses database inventori bersama secara
                real-time lintas cabang dan perangkat.
              </p>

              <div className="mt-6 space-y-4">
                {error && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800 leading-relaxed">
                    {error}
                  </div>
                )}

                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleGoogleSignIn()}
                  className="w-full inline-flex items-center justify-center gap-3 px-5 py-3.5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-xl disabled:opacity-60 transition-colors cursor-pointer"
                >
                  <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#EA4335"
                      d="M12 5.04c1.68 0 3.19.58 4.38 1.71l3.28-3.28C17.67 1.62 15.08.6 12 .6 7.36.6 3.35 3.26 1.4 7.13l3.82 2.97C6.13 7.21 8.83 5.04 12 5.04z"
                    />
                    <path
                      fill="#4285F4"
                      d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58l3.71 2.88c2.17-2 3.71-4.95 3.71-8.7z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.22 14.9A7.01 7.01 0 0 1 4.86 12c0-1.01.18-1.99.49-2.9L1.53 6.13A11.4 11.4 0 0 0 .6 12c0 1.85.44 3.6 1.22 5.15l3.4-2.25z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 23.4c3.08 0 5.66-1.02 7.55-2.77l-3.71-2.88c-1.03.69-2.34 1.1-3.84 1.1-3.17 0-5.86-2.14-6.82-5.02l-3.78 2.93C3.35 20.66 7.36 23.4 12 23.4z"
                    />
                  </svg>
                  <span>{submitting ? 'Menghubungkan ke Google...' : 'Masuk dengan Google'}</span>
                  <ArrowRight className="w-4 h-4" />
                </button>

                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Anggota staf baru yang masuk pertama kali akan otomatis terdaftar dengan status 0
                  lokasi sampai Admin Pusat menetapkan akses cabang di menu{' '}
                  <span className="font-medium text-slate-700">Cabang &amp; Akun</span>.
                </p>
              </div>
            </div>
          )}

          <div className="mt-8 pt-5 border-t border-slate-100 space-y-2 text-xs text-slate-500">
            <div className="flex items-baseline justify-between">
              <span>Acuan Utama Stok</span>
              <span className="font-mono text-slate-900">KODE STOK (SKU)</span>
            </div>
            <div className="flex items-baseline justify-between">
              <span>Database Backend</span>
              <span className="font-mono text-slate-900">Firebase Firestore (Shared)</span>
            </div>
            <div className="flex items-baseline justify-between">
              <span>Sinkronisasi &amp; Offline</span>
              <span className="font-mono text-slate-900">Real-Time + Antrean Offline</span>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
