import Link from 'next/link';

export function Nav() {
  return (
    <nav className="flex gap-6 text-sm text-slate-400">
      <Link className="hover:text-white" href="/">
        Overview
      </Link>
      <Link className="hover:text-white" href="/calendar">
        Calendar
      </Link>
      <Link className="hover:text-white" href="/history">
        Publish history
      </Link>
    </nav>
  );
}
