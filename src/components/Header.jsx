export default function Header({ path }) {
  const isActive = (prefix) => (prefix === '/' ? path === '/' : path.startsWith(prefix))

  return (
    <>
      <header className="site-header">
        <div className="site-header-inner">
          <a className="brand" href="#/">
            <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 2v3M5 22h14M8 22v-3a4 4 0 0 1 2-3.5V9a2 2 0 0 1 4 0v6.5A4 4 0 0 1 16 19v3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
              <circle cx="12" cy="8" r="2.4" fill="currentColor" />
            </svg>
            <span>
              <strong>Streetlight</strong>
              <small>Fault Reporting</small>
            </span>
          </a>

          <nav className="site-nav" aria-label="Main">
            <a href="#/report" className={isActive('/report') ? 'is-active' : ''}>
              Report
            </a>
            <a href="#/track" className={isActive('/track') ? 'is-active' : ''}>
              Track
            </a>
            <a href="#/admin" className={isActive('/admin') ? 'is-active' : ''}>
              Admin
            </a>
          </nav>
        </div>
      </header>

      <nav className="tabbar" aria-label="Primary">
        <a href="#/" className={isActive('/') ? 'is-active' : ''} aria-current={isActive('/') ? 'page' : undefined}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
          </svg>
          <span>Home</span>
        </a>
        <a href="#/report" className={isActive('/report') ? 'is-active' : ''} aria-current={isActive('/report') ? 'page' : undefined}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="1.8" />
            <path d="M12 8.5v7M8.5 12h7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
          <span>Report</span>
        </a>
        <a href="#/track" className={isActive('/track') ? 'is-active' : ''} aria-current={isActive('/track') ? 'page' : undefined}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
            <path d="m16 16 4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
          <span>Track</span>
        </a>
        <a href="#/admin" className={isActive('/admin') ? 'is-active' : ''} aria-current={isActive('/admin') ? 'page' : undefined}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M12 3.5 19 6v6c0 4-3 7-7 8.5-4-1.5-7-4.5-7-8.5V6z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            <path d="m9 12 2 2 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>Admin</span>
        </a>
      </nav>
    </>
  )
}
