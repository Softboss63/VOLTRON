import { useEffect, useState } from 'react';

// SportyBet syncs every 10 minutes; show exactly when the next one lands.
export default function RefreshCountdown({ nextRefreshAt }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  // Pages without a board payload still show the sync countdown: the
  // next 10-minute boundary is when the sync runs.
  const target = nextRefreshAt && Date.parse(nextRefreshAt) > now
    ? Date.parse(nextRefreshAt)
    : Math.ceil((now + 1) / 600000) * 600000;
  const remaining = Math.max(0, target - now);
  const minutes = Math.floor(remaining / 60000);
  const seconds = Math.floor(remaining % 60000 / 1000);
  return <span role="timer" aria-label={`Next SportyBet refresh in ${minutes} minutes ${seconds} seconds`}>
    Next refresh {remaining ? `${minutes}:${String(seconds).padStart(2, '0')}` : 'due…'}
  </span>;
}
