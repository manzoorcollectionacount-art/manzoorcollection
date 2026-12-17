import { format, isValid } from 'date-fns';

export const safeFormat = (date: any, formatStr: string) => {
  if (!date) return '';
  const d = new Date(date);
  if (!isValid(d)) return '';
  try {
    return format(d, formatStr);
  } catch (e) {
    return '';
  }
};

export function parseLocalDateMs(ymd: string, endOfDayFlag = false): number {
  const parts = String(ymd || '').split('-');
  if (parts.length !== 3) {
    const fallback = new Date(ymd);
    if (isNaN(fallback.getTime())) return 0;
    if (endOfDayFlag) fallback.setHours(23, 59, 59, 999);
    else fallback.setHours(0, 0, 0, 0);
    return fallback.getTime();
  }
  const [y, m, d] = parts;
  const dt = new Date(Number(y), Number(m) - 1, Number(d));
  if (endOfDayFlag) dt.setHours(23, 59, 59, 999);
  else dt.setHours(0, 0, 0, 0);
  return dt.getTime();
}

export function subscribeMidnightOrResume(onTickOrResume: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const timer = setInterval(onTickOrResume, 60_000);
  const onResume = () => {
    if (typeof document === 'undefined' || !document.hidden) {
      onTickOrResume();
    }
  };
  window.addEventListener('focus', onResume);
  window.addEventListener('pageshow', onResume);
  document.addEventListener('visibilitychange', onResume);
  return () => {
    clearInterval(timer);
    window.removeEventListener('focus', onResume);
    window.removeEventListener('pageshow', onResume);
    document.removeEventListener('visibilitychange', onResume);
  };
}

